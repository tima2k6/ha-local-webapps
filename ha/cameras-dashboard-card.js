// Custom Home Assistant Lovelace card for Frigate cameras & recorded events.
// Clean Wyze/Ring-style Live + Events browser backed by Frigate's HA WebSocket API
// (`frigate/events/get`, `frigate/event/retain`) and notification HTTP proxy endpoints.
// Works locally and remotely via Nabu Casa using Home Assistant's own auth session.
//
// Deployed to /config/www/cameras-dashboard-card.js via ./deploy.sh and registered as
// /local/cameras-dashboard-card.js?v=N (bump N in HA Dashboard Resources after edits).

const DEFAULT_CAMERAS = [
  { id: 'ring_front_door', entity: 'camera.ring_front_door', name: 'Front Door', onDemand: true },
  { id: 'driveway_cam', entity: 'camera.driveway_cam', name: 'Driveway' },
  { id: 'front_yard_cam', entity: 'camera.front_yard_cam', name: 'Front Yard' },
  { id: 'backyard_cam', entity: 'camera.backyard_cam', name: 'Backyard' },
  { id: 'backyard_cam_2', entity: 'camera.backyard_cam_2', name: 'Backyard 2' },
  { id: 'liams_room', entity: 'camera.liams_room', name: "Liam's Room" },
];

const LABEL_OPTIONS = [
  { id: 'all', name: 'All' },
  { id: 'ring_motion', name: 'Ring Motion' },
  { id: 'doorbell', name: 'Doorbell' },
  { id: 'person', name: 'Person' },
  { id: 'car', name: 'Car' },
  { id: 'dog', name: 'Dog' },
  { id: 'cat', name: 'Cat' },
];

const RANGE_OPTIONS = [
  { id: 'today', name: 'Today' },
  { id: '7d', name: '7 Days' },
  { id: 'all', name: 'All (14d)' },
  { id: 'saved', name: '★ Saved' },
];

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

const titleCase = (s) =>
  String(s || 'Event')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());

function formatDuration(start, end) {
  if (!end || end <= start) return 'In progress';
  const total = Math.max(1, Math.round(end - start));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatTimeShort(ts) {
  if (!ts) return '';
  return new Date(ts * 1000).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatRelative(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diffSec < 45) return 'just now';
  const mins = Math.max(1, Math.floor(diffSec / 60));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function dayGroupLabel(ts) {
  const d = new Date(ts * 1000);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDay) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function dayKey(ts) {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function startOfTodayEpoch() {
  const now = new Date();
  return Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000);
}

class CamerasDashboardCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._tab = 'live';
    this._eventLayout = 'list';
    this._eventLimit = 80;
    this._recent = [];
    this._camFilter = 'all';
    this._labelFilter = 'all';
    this._rangeFilter = '7d';
    this._events = [];
    this._lastByCamera = {};
    this._loading = false;
    this._error = '';
    this._modalEventId = null;
    this._modalMode = 'video'; // 'video' | 'snapshot' | 'preview'
    this._liveCamId = null;
    this._detailCamId = null;
    this._timelineTime = Date.now() / 1000;
    this._timelineScale = 0.4;
    this._historyRequest = null;
    this._gridVisible = new Set();
    this._gridStreams = new Map();
    this._onVisibility = () => this._syncGridStreams();
    this._snapshotTick = Date.now();
    this._lastStateKey = '';
    this._initialLoaded = false;
    this._onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (this._detailCamId) { this._backToGrid(); return; }
        if (this._modalEventId || this._liveCamId) {
          this._closeModals();
        }
      } else if (e.composedPath().some(el => ['INPUT', 'VIDEO', 'BUTTON'].includes(el.tagName) || el.isContentEditable)) {
        return;
      } else if (this._modalEventId && e.key === 'ArrowLeft') {
        this._stepModal(-1);
      } else if (this._modalEventId && e.key === 'ArrowRight') {
        this._stepModal(1);
      }
    };
  }

  setConfig(config) {
    this.config = {
      instance_id: 'frigate',
      alerts_entity: 'input_boolean.camera_alerts',
      cameras: DEFAULT_CAMERAS,
      ...config,
    };
    this._camMap = Object.fromEntries(this.config.cameras.map((c) => [c.id, c]));
    this._renderAll();
  }

  getCardSize() {
    return 10;
  }

  connectedCallback() {
    document.addEventListener('keydown', this._onKeyDown);
    document.addEventListener('visibilitychange', this._onVisibility);
    this._tickTimer = window.setInterval(() => {
      if (this._detailCamId && this._liveCamId && !this._timelineDragging && !document.hidden) {
        this._timelineTime = Date.now() / 1000;
        this._paintTimeline();
        if (!this._historyLoading && Date.now() - this._historyUpdated > 60000) this._fetchCameraHistory(this._detailCamId);
      }
      if (this._tab === 'live' && !this._liveCamId && !this._modalEventId && !document.hidden) {
        if (!this._detailCamId && !this._loading && Date.now() - this._lastFetch > 60000) this._fetchEvents();
        this._snapshotTick = Date.now();
        this._refreshLiveThumbnails();
      }
    }, 4000);
  }

  disconnectedCallback() {
    document.removeEventListener('keydown', this._onKeyDown);
    document.removeEventListener('visibilitychange', this._onVisibility);
    this._stopGridStreams();
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    this._historyRequest = null;
    this._detailCamId = null;
    this._setDetailLayout();
    this._closePlayer();
    this._initialLoaded = false;
    this._hass = null;
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (!this.config) return;

    const trackedIds = [
      this.config.alerts_entity,
      ...this.config.cameras.map((c) => c.entity),
    ].filter(Boolean);
    const key = trackedIds
      .map((id) => {
        const st = hass.states[id];
        return st ? `${st.state}:${st.last_updated}` : 'missing';
      })
      .join('|');

    if (first && !this._initialLoaded) {
      this._initialLoaded = true;
      this._fetchEvents();
    }

    if (key !== this._lastStateKey) {
      this._lastStateKey = key;
      this._updateHeaderAndLive();
      if (this._liveCamId) {
        const state = hass.states[this._camMap[this._liveCamId]?.entity];
        const available = state && !['unavailable', 'unknown', 'off'].includes(state.state);
        const offline = this.shadowRoot.querySelector('[data-role="live-slot"] .thumb-fallback');
        if (!!available === !!offline) this._renderLivePlayer();
      }
    }
  }

  _cameraName(camId) {
    return this._camMap?.[camId]?.name || titleCase(camId);
  }

  _thumbUrl(ev) {
    const id = encodeURIComponent(ev.id);
    if (ev.has_snapshot === true) {
      return `/api/frigate/notifications/${id}/snapshot.jpg?bbox=1`;
    }
    return `/api/frigate/notifications/${id}/thumbnail.jpg`;
  }

  _alertsOn() {
    const id = this.config?.alerts_entity;
    return Boolean(id && this._hass?.states?.[id]?.state === 'on');
  }

  async _fetchEvents(extend = false) {
    if (!this._hass || !this.config || this._detailCamId) return;
    if (!extend) this._eventLimit = 80;
    const live = this._tab === 'live';
    const request = this._eventRequest = Symbol();
    this._lastFetch = Date.now();
    this._loading = true;
    this._error = '';
    this._renderMain();

    const msg = {
      type: 'frigate/events/get',
      instance_id: this.config.instance_id,
      limit: this._eventLimit,
    };

    if (!live && this._camFilter !== 'all') {
      msg.cameras = [this._camFilter];
    }
    if (!live && this._labelFilter !== 'all') {
      msg.labels = [this._labelFilter];
    }
    if (!live && this._rangeFilter === 'today') {
      msg.after = startOfTodayEpoch();
    } else if (live || this._rangeFilter === '7d') {
      msg.after = Math.floor(Date.now() / 1000) - 7 * 86400;
    } else if (this._rangeFilter === 'saved') {
      msg.favorites = true;
    }

    try {
      const res = await this._hass.callWS(msg);
      if (request !== this._eventRequest) return;
      const list = typeof res === 'string' ? JSON.parse(res) : Array.isArray(res) ? res : [];
      this._events = list.sort((a,b) => b.start_time - a.start_time);

      // Keep "last event per camera" updated whenever querying across all cameras/labels
      if (live || (this._camFilter === 'all' && this._labelFilter === 'all' && this._rangeFilter === '7d')) {
        this._recent = list.slice(0, 4);
        const latest = {};
        for (const ev of list) {
          if (!latest[ev.camera] || ev.start_time > latest[ev.camera].start_time) {
            latest[ev.camera] = ev;
          }
        }
        this._lastByCamera = latest;
        this._updateLiveLastLabels();
      }
    } catch (err) {
      if (request !== this._eventRequest) return;
      this._error = err?.message || 'Could not load recorded events from Frigate.';
    } finally {
      if (request !== this._eventRequest) return;
      this._loading = false;
      this._updateTabCounts();
      this._renderMain();
    }
  }

  async _toggleRetain(eventId) {
    const idx = this._events.findIndex((e) => e.id === eventId);
    if (idx === -1 || !this._hass) return;
    const ev = this._events[idx];
    const nextRetain = !ev.retain_indefinitely;

    try {
      await this._hass.callWS({
        type: 'frigate/event/retain',
        instance_id: this.config.instance_id,
        event_id: eventId,
        retain: nextRetain,
      });
      const current = this._events.find(e => e.id === eventId);
      if (current) current.retain_indefinitely = nextRetain;
      if (!this._detailCamId && this._rangeFilter === 'saved' && !nextRetain) {
        this._events = this._events.filter((e) => e.id !== eventId);
        if (this._modalEventId === eventId) {
          this._closePlayer();
        }
      }
      this._renderMain();
      if (this._detailCamId) this._renderHistory();
      const save = this.shadowRoot?.querySelector('[data-action="save"]');
      if (save && this._modalEventId === eventId) {
        save.textContent = nextRetain ? '★ Saved Forever' : '☆ Save Forever';
        save.classList.toggle('primary', nextRetain);
      }
    } catch (err) {
      this._error = err?.message || 'Failed to update saved state.';
      this._renderMain();
    }
  }

  _toggleAlerts() {
    const id = this.config?.alerts_entity;
    if (!id || !this._hass) return;
    this._hass.callService('input_boolean', 'toggle', { entity_id: id });
  }

  _switchTab(tab) {
    if (this._tab === tab) return;
    this._closePlayer();
    this._tab = tab;
    this._events = [];
    this._updateTabButtons();
    this._fetchEvents();
  }

  _openCameraEvents(camId) {
    this._camFilter = camId;
    this._labelFilter = 'all';
    this._rangeFilter = '7d';
    this._eventLayout = 'list';
    this._switchTab('events');
    this.shadowRoot.querySelector('.wrap').scrollIntoView({block:'start'});
  }

  _openCameraDetail(camId, selected = null) {
    if (!this._camMap?.[camId]) return;
    this._stopGridStreams();
    this._closePlayer();
    this._returnToEvents = this._tab === 'events';
    this._returnEvent = this._returnToEvents && selected?.id;
    this._returnLimit = this._eventLimit;
    this._detailCamId = camId;
    this._timelineScale = 0.4;
    this._timelineDragging = false;
    this._pendingSeek = null;
    this.shadowRoot.querySelector('.wrap').scrollIntoView({block:'start'});
    this._eventRequest = null;
    this._timelineTime = Date.now() / 1000;
    this._events = selected ? [selected] : [];
    this._setDetailLayout();
    if (selected) this._playTimelineEvent(selected.id);
    else this._openLivePlayer(camId);
    this._fetchCameraHistory(camId);
  }

  _backToGrid() {
    this._historyRequest = null;
    this._detailCamId = null;
    this._closePlayer();
    this._setDetailLayout();
    this._tab = this._returnToEvents ? 'events' : 'live';
    this._updateTabButtons();
    this._events = [];
    this._eventLimit = this._returnLimit || 80;
    const anchor = this._returnEvent;
    this._fetchEvents(true).then(() => {
      if (!anchor || this._detailCamId || this._tab !== 'events') return;
      const row = this.shadowRoot.querySelector('#main [data-ev-id="' + CSS.escape(anchor) + '"]');
      row?.scrollIntoView({block:'center'});
      row?.focus({preventScroll:true});
    });
  }

  async _fetchCameraHistory(camId) {
    const token = this._historyRequest = Symbol();
    this._historyUpdated = Date.now();
    this._historyLoading = true;
    this._historyError = '';
    this._renderTimeline();
    try {
      const response = await this._hass.callWS({
        type: 'frigate/events/get', instance_id: this.config.instance_id,
        cameras: [camId], after: Math.floor(Date.now() / 1000) - 86400, limit: 200,
      });
      if (this._historyRequest !== token || this._detailCamId !== camId) return;
      const events = typeof response === 'string' ? JSON.parse(response) : response;
      const selected = this._events.find(e => e.id === this._modalEventId);
      this._events = Array.isArray(events) ? events.filter(e => e.camera === camId) : [];
      if (selected && !this._events.some(e => e.id === selected.id)) this._events.push(selected);
      this._events.sort((a,b) => b.start_time - a.start_time);
    } catch (error) {
      if (this._historyRequest !== token) return;
      this._historyError = error?.message || 'Could not load camera events.';
    } finally {
      if (this._historyRequest === token) {
        this._historyLoading = false;
        this._renderTimeline();
      }
    }
  }

  _setDetailLayout() {
    const root = this.shadowRoot;
    root.querySelector('.wrap')?.classList.toggle('camera-detail', Boolean(this._detailCamId));
    const head = root.getElementById('detail-head');
    if (head) {
      head.hidden = !this._detailCamId;
      head.querySelector('[data-role="detail-name"]').textContent = this._camMap?.[this._detailCamId]?.name || '';
    }
    const history = root.getElementById('camera-history');
    if (history) history.replaceChildren();
    const timeline = root.getElementById('camera-timeline');
    if (timeline) {
      timeline.hidden = !this._detailCamId;
      if (!this._detailCamId) timeline.innerHTML = '';
    }
  }

  _renderTimeline() {
    const root = this.shadowRoot.getElementById('camera-timeline');
    if (!root || !this._detailCamId) return;
    if (!root.firstElementChild) {
      root.innerHTML = `<div class="timeline-head"><strong>Event timeline</strong>
        <div class="timeline-nav"><button class="btn" data-timeline-latest>Latest event</button>
        <button class="btn primary" data-timeline-live>● Go live</button></div></div>
        <div class="timeline-ruler" tabindex="0" role="slider" aria-label="Timeline time">
          <div class="timeline-track"></div><div class="timeline-playhead"></div>
        </div>
        <div class="timeline-status" aria-live="polite"></div>
        <div class="timeline-nav"><button class="btn" data-timeline-older>← Older</button>
          <button class="btn" data-zoom aria-label="Change timeline zoom">Zoom in</button>
          <button class="btn" data-timeline-newer>Newer →</button></div>`;
      const ruler = root.querySelector('.timeline-ruler');
      root.querySelector('[data-zoom]').onclick = e => {
        this._timelineScale = this._timelineScale === 0.4 ? 4 : 0.4;
        e.currentTarget.textContent = this._timelineScale === 4 ? 'Zoom out' : 'Zoom in';
        this._paintTimeline();
      };
      let drag = null;
      let suppressClick = false;
      ruler.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        drag = { x: e.clientX, time: this._timelineTime, moved: false };
      });
      ruler.addEventListener('pointermove', e => {
        if (!drag) return;
        const dx = e.clientX - drag.x;
        if (Math.abs(dx) > 4) {
          drag.moved = true;
          this._timelineDragging = true;
          ruler.setPointerCapture(e.pointerId);
        }
        if (!drag.moved) return;
        this._timelineTime = Math.min(Date.now() / 1000, Math.max(this._historyStart(), drag.time - dx / this._timelineScale));
        this._paintTimeline();
      });
      const finish = e => {
        if (!drag) return;
        const moved = drag.moved;
        drag = null;
        this._timelineDragging = false;
        if (moved) {
          suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 0);
          this._seekTimeline(this._timelineTime);
        }
      };
      ruler.addEventListener('pointerup', finish);
      ruler.addEventListener('pointercancel', () => { drag = null; this._timelineDragging = false; });
      ruler.addEventListener('click', e => {
        if (suppressClick) { suppressClick = false; return; }
        const marker = e.target.closest('[data-timeline-event]');
        if (marker) { this._playTimelineEvent(marker.dataset.timelineEvent); return; }
        if (e.detail === 0) return;
        const rect = ruler.getBoundingClientRect();
        this._seekTimeline(this._timelineTime + (e.clientX - rect.left - rect.width / 2) / this._timelineScale);
      });
      ruler.addEventListener('keydown', e => {
        if (e.target !== ruler || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault(); e.stopPropagation();
        this._seekTimeline(this._timelineTime + (e.key === 'ArrowRight' ? 30 : -30));
      });
      root.querySelector('[data-timeline-live]').onclick = () => this._openLivePlayer(this._detailCamId);
      root.querySelector('[data-timeline-latest]').onclick = () => {
        if (this._events[0]) this._playTimelineEvent(this._events[0].id);
      };
      root.querySelector('[data-timeline-newer]').onclick = () => this._stepTimeline(1);
      root.querySelector('[data-timeline-older]').onclick = () => this._stepTimeline(-1);
    }
    this._paintTimeline();
    this._renderHistory();
  }

  _paintTimeline() {
    const root = this.shadowRoot.getElementById('camera-timeline');
    if (!root || !this._detailCamId) return;
    const history = this.shadowRoot.getElementById('camera-history');
    const previous = history.querySelector('[aria-current="true"]');
    if (previous?.dataset.evId !== this._modalEventId) {
      previous?.removeAttribute('aria-current');
      if (this._modalEventId) history.querySelector('[data-ev-id="' + CSS.escape(this._modalEventId) + '"]')?.setAttribute('aria-current','true');
    }
    const track = root.querySelector('.timeline-track');
    if (!track) return;
    const time = this._timelineTime;
    const scale = this._timelineScale;
    const radius = 1200 / scale;
    const min = Math.max(this._historyStart(), time - radius);
    const max = Math.min(Date.now() / 1000, time + radius);
    const ticks = [];
    const step = scale === 4 ? 30 : 300;
    for (let t = Math.ceil(min / step) * step; t <= max; t += step) {
      for (let n = 1; n < 5; n++) {
        const x = t - n * step / 5;
        ticks.push(`<span class="timeline-minor" style="left:calc(50% + ${(x - time) * scale}px)"></span>`);
      }
      const label = new Date(t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: scale === 4 ? '2-digit' : undefined });
      ticks.push(`<span class="timeline-tick" style="left:calc(50% + ${(t - time) * scale}px)">${esc(label)}</span>`);
    }
    const events = this._events.filter(ev => ev.camera === this._detailCamId);
    const markers = events.filter(ev => ev.start_time <= max && (ev.end_time || ev.start_time) >= min).map(ev => {
      const left = (ev.start_time - time) * scale;
      const width = Math.max(12, ((ev.end_time || ev.start_time) - ev.start_time) * scale);
      const label = `${titleCase(ev.label)} · ${new Date(ev.start_time * 1000).toLocaleTimeString()}`;
      return `<button class="timeline-marker" aria-current="${ev.id === this._modalEventId}" data-timeline-event="${esc(ev.id)}" title="${esc(label)}" aria-label="${esc(label)}" style="left:calc(50% + ${left}px);width:${width}px"></button>`;
    });
    track.innerHTML = ticks.join('') + markers.join('');
    const active = events.find(ev => ev.start_time <= time && time <= (ev.end_time || ev.start_time));
    const stamp = new Date(time * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
    const current = events.findIndex(ev => ev.id === this._modalEventId);
    const live = this._liveCamId && !this._timelineDragging;
    const summary = !events.length ? 'No events in the last 24 hours'
      : live ? 'Latest event · ' + formatRelative(events[0].start_time)
      : stamp + ' · ' + (active ? titleCase(active.label) : 'No recording');
    root.querySelector('.timeline-status').textContent = this._historyLoading && !events.length
      ? 'Loading events…' : this._historyError || summary;
    const ruler = root.querySelector('.timeline-ruler');
    ruler.setAttribute('aria-valuemin', String(Math.floor(this._historyStart())));
    ruler.setAttribute('aria-valuemax', String(Math.floor(Date.now()/1000)));
    ruler.setAttribute('aria-valuenow', String(Math.floor(time)));
    ruler.setAttribute('aria-valuetext', stamp);
    root.querySelector('[data-timeline-newer]').disabled = current >= 0 ? current === 0 : !events.some(ev => ev.start_time > time);
    root.querySelector('[data-timeline-older]').disabled = current >= 0 ? current === events.length-1 : !events.some(ev => ev.start_time < time);
    root.querySelector('[data-timeline-latest]').disabled = !events.length;
    root.querySelector('[data-timeline-live]').hidden = !!this._liveCamId;
    const badge = this.shadowRoot.querySelector('[data-role="detail-kind"]');
    const kind = this.shadowRoot.querySelector('#player-root .player-kind');
    badge.textContent = kind?.textContent || 'NO EVENT';
    badge.className = kind?.className || 'player-kind is-still';
  }

  _historyStart() {
    return Math.min(Date.now()/1000 - 86400, this._events.at(-1)?.start_time ?? Infinity);
  }

  _seekTimeline(time) {
    this._timelineTime = Math.min(Date.now() / 1000, Math.max(this._historyStart(), time));
    const ev = this._events.find(e => e.camera === this._detailCamId && e.start_time <= this._timelineTime && this._timelineTime <= (e.end_time || e.start_time));
    if (ev) this._playTimelineEvent(ev.id, this._timelineTime - ev.start_time);
    else {
      this._closePlayer();
      const slot = this.shadowRoot.getElementById('player-root');
      slot.innerHTML = '<div class="timeline-gap">No event recording at this time</div>';
    }
    this._paintTimeline();
  }

  _playTimelineEvent(id, offset = 0) {
    const ev = this._events.find(e => e.id === id);
    if (!ev) return;
    this._timelineTime = ev.start_time + offset;
    const video = this.shadowRoot.querySelector('#player-root video');
    if (this._modalEventId === id && video && Number.isFinite(video.duration)) {
      video.currentTime = Math.min(offset, video.duration);
      this._paintTimeline();
      return;
    }
    this._pendingSeek = offset;
    this._openEventPlayer(id);
    this._paintTimeline();
  }

  _stepTimeline(direction) {
    const events = this._events.filter(e => e.camera === this._detailCamId);
    const current = events.find(e => e.id === this._modalEventId);
    if (current) {
      const idx = events.indexOf(current);
      const next = events[idx - direction];
      if (next) this._playTimelineEvent(next.id);
      return;
    }
    const next = direction > 0 ? events.filter(e => e.start_time > this._timelineTime).sort((a,b) => a.start_time - b.start_time)[0]
      : events.filter(e => e.start_time < this._timelineTime - 1).sort((a,b) => b.start_time - a.start_time)[0];
    if (next) this._playTimelineEvent(next.id);
  }

  _openEventPlayer(eventId) {
    const ev = this._events.find((e) => e.id === eventId);
    if (!ev) return;
    this._liveCamId = null;
    this._modalEventId = eventId;
    this._modalMode = ev.has_clip === false ? 'snapshot' : 'video';
    this._renderEventPlayer();
    this._paintTimeline();
  }

  _openLivePlayer(camId) {
    this._closePlayer();
    this._tab = 'live';
    this._updateTabButtons();
    this._renderMain();
    this._modalEventId = null;
    this._liveCamId = camId;
    this._renderLivePlayer();
    if (this._detailCamId) {
      this._timelineTime = Date.now() / 1000;
      this._pendingSeek = null;
      this._paintTimeline();
    }
  }

  _closePlayer() {
    this.shadowRoot?.querySelector('.ev-card[aria-current]')?.removeAttribute('aria-current');
    this._modalEventId = null;
    this._liveCamId = null;
    const playerRoot = this.shadowRoot?.getElementById('player-root');
    if (playerRoot) {
      playerRoot.querySelectorAll('video').forEach((v) => {
        try {
          v.releaseClip?.(); v.pause?.();
          v.removeAttribute?.('src');
          v.load?.();
        } catch (_) {}
      });
      playerRoot.innerHTML = '';
    }
  }

  _closeModals() {
    this._closePlayer();
  }

  _stepModal(delta) {
    if (this._detailCamId) return this._stepTimeline(delta);
    const idx = this._events.findIndex((e) => e.id === this._modalEventId);
    if (idx === -1) return;
    const next = this._events[idx + delta];
    if (!next) return;
    this._modalEventId = next.id;
    this._modalMode = next.has_clip === false ? 'snapshot' : 'video';
    this._renderEventPlayer();
  }

  _renderAll() {
    if (!this.shadowRoot) return;
    this._stopGridStreams();
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          box-sizing: border-box;
          color: var(--primary-text-color);
          font-family: var(--paper-font-body1_-_font-family, inherit);
        }
        * { box-sizing: border-box; }
        .wrap {
          max-width: 1280px;
          margin: 0 auto;
          padding: 12px 14px 36px;
        }
        .topbar {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          margin-bottom: 14px;
          padding: 10px 14px;
          background: var(--card-background-color, #1e1e1e);
          border: 1px solid var(--divider-color, rgba(255,255,255,0.1));
          border-radius: var(--ha-card-border-radius, 14px);
        }
        .brand {
          display: flex;
          align-items: center;
          gap: 12px;
          flex-wrap: wrap;
        }
        .title {
          font-size: 1.15rem;
          font-weight: 600;
          letter-spacing: -0.01em;
        }
        .tabs {
          display: inline-flex;
          background: var(--secondary-background-color, rgba(127,127,127,0.14));
          padding: 3px;
          border-radius: 10px;
          gap: 2px;
        }
        .tab-btn {
          border: 0;
          background: transparent;
          color: var(--secondary-text-color);
          font: inherit;
          font-size: 0.9rem;
          font-weight: 600;
          padding: 6px 14px;
          border-radius: 8px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          transition: background 0.15s ease, color 0.15s ease;
        }
        .tab-btn.active {
          background: var(--primary-color);
          color: var(--text-primary-color, #fff);
        }
        .count-badge {
          font-size: 0.75rem;
          padding: 1px 7px;
          border-radius: 999px;
          background: rgba(0, 0, 0, 0.22);
        }
        .actions {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .pill-btn {
          border: 1px solid var(--divider-color, rgba(255,255,255,0.15));
          background: var(--secondary-background-color, rgba(127,127,127,0.12));
          color: var(--primary-text-color);
          font: inherit;
          font-size: 0.85rem;
          font-weight: 500;
          padding: 7px 12px;
          border-radius: 999px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          transition: opacity 0.15s ease, background 0.15s ease;
        }
        .pill-btn:hover { opacity: 0.9; }
        .pill-btn.alerts-on {
          background: rgba(46, 160, 67, 0.18);
          border-color: rgba(46, 160, 67, 0.45);
          color: #4ade80;
        }
        .pill-btn.alerts-off {
          color: var(--secondary-text-color);
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: currentColor;
        }
        .cam-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
          gap: 14px;
        }
        .cam-card {
          background: var(--card-background-color, #1e1e1e);
          border: 1px solid var(--divider-color, rgba(255,255,255,0.1));
          border-radius: var(--ha-card-border-radius, 14px);
          overflow: hidden;
          display: flex;
          flex-direction: column;
        }
        .thumb-wrap {
          position: relative;
          width: 100%;
          aspect-ratio: 16 / 9;
          background: #0d1117;
          overflow: hidden;
          cursor: pointer;
        }
        .thumb-wrap img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        .grid-stream-slot { position: absolute; inset: 0; overflow: hidden; }
        .grid-stream-slot ha-camera-stream {
          position: absolute; inset: 0; display: block; width: 100%; height: 100%;
          opacity: 0; pointer-events: none;
        }
        .grid-stream-slot ha-camera-stream.stream-ready { opacity: 1; }
        .thumb-fallback {
          position: absolute;
          inset: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #8b949e;
          font-size: 0.85rem;
          background: #0d1117;
        }
        .status-chip {
          position: absolute;
          z-index: 1;
          pointer-events: none;
          top: 10px;
          left: 10px;
          padding: 3px 9px;
          border-radius: 999px;
          font-size: 0.74rem;
          font-weight: 600;
          background: rgba(15, 23, 42, 0.75);
          color: #e2e8f0;
          backdrop-filter: blur(6px);
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .status-chip.live {
          color: #4ade80;
        }
        .cam-body {
          padding: 12px 14px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .cam-title {
          font-size: 1rem;
          font-weight: 600;
          margin-bottom: 2px;
        }
        .cam-sub {
          font-size: 0.8rem;
          color: var(--secondary-text-color);
        }
        .cam-btns {
          display: flex;
          gap: 6px;
          flex-shrink: 0;
        }
        .btn {
          border: 1px solid var(--divider-color, rgba(255,255,255,0.14));
          background: var(--secondary-background-color, rgba(127,127,127,0.14));
          color: var(--primary-text-color);
          font: inherit;
          font-size: 0.82rem;
          font-weight: 600;
          padding: 6px 11px;
          border-radius: 9px;
          cursor: pointer;
          text-decoration: none;
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .btn.primary {
          background: var(--primary-color);
          border-color: transparent;
          color: var(--text-primary-color, #fff);
        }
        .filters {
          background: var(--card-background-color, #1e1e1e);
          border: 1px solid var(--divider-color, rgba(255,255,255,0.1));
          border-radius: var(--ha-card-border-radius, 14px);
          padding: 10px 14px;
          margin-bottom: 16px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .filter-row {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .filter-label {
          font-size: 0.78rem;
          font-weight: 600;
          color: var(--secondary-text-color);
          width: 58px;
          flex-shrink: 0;
        }
        .chip {
          border: 1px solid var(--divider-color, rgba(255,255,255,0.12));
          background: transparent;
          color: var(--primary-text-color);
          font: inherit;
          font-size: 0.82rem;
          font-weight: 500;
          padding: 5px 11px;
          border-radius: 999px;
          cursor: pointer;
        }
        .chip.selected {
          background: var(--primary-color);
          border-color: transparent;
          color: var(--text-primary-color, #fff);
          font-weight: 600;
        }
        .day-heading {
          font-size: 0.92rem;
          font-weight: 700;
          color: var(--secondary-text-color);
          margin: 16px 2px 10px;
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .events-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
          gap: 12px;
        }
        .ev-card {
          background: var(--card-background-color, #1e1e1e);
          border: 1px solid var(--divider-color, rgba(255,255,255,0.1));
          border-radius: var(--ha-card-border-radius, 12px);
          overflow: hidden;
          cursor: pointer;
          transition: transform 0.12s ease, border-color 0.12s ease;
        }
        .ev-card:hover {
          transform: translateY(-1px);
          border-color: var(--primary-color);
        }
        .obj-badge {
          position: absolute;
          top: 8px;
          left: 8px;
          padding: 3px 9px;
          border-radius: 999px;
          font-size: 0.75rem;
          font-weight: 700;
          background: rgba(15, 23, 42, 0.8);
          color: #f8fafc;
          backdrop-filter: blur(4px);
        }
        .obj-badge.person { background: rgba(37, 99, 235, 0.88); }
        .obj-badge.car { background: rgba(13, 148, 136, 0.88); }
        .star-btn {
          position: absolute;
          top: 8px;
          right: 8px;
          width: 30px;
          height: 30px;
          border-radius: 50%;
          border: 0;
          background: rgba(15, 23, 42, 0.75);
          color: #cbd5e1;
          font-size: 1rem;
          line-height: 1;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .star-btn.saved {
          color: #fbbf24;
          background: rgba(15, 23, 42, 0.9);
        }
        .dur-badge {
          position: absolute;
          bottom: 8px;
          right: 8px;
          padding: 2px 7px;
          border-radius: 6px;
          font-size: 0.74rem;
          font-weight: 600;
          background: rgba(0, 0, 0, 0.75);
          color: #fff;
        }
        .ev-foot {
          padding: 9px 11px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 0.84rem;
        }
        .ev-cam {
          font-weight: 600;
        }
        .ev-time {
          color: var(--secondary-text-color);
          font-size: 0.8rem;
        }
        .empty {
          padding: 40px 20px;
          text-align: center;
          color: var(--secondary-text-color);
          background: var(--card-background-color, #1e1e1e);
          border: 1px solid var(--divider-color, rgba(255,255,255,0.1));
          border-radius: var(--ha-card-border-radius, 14px);
        }
        .error-box {
          padding: 14px 16px;
          border-radius: 12px;
          background: rgba(239, 68, 68, 0.14);
          border: 1px solid rgba(239, 68, 68, 0.4);
          color: #fca5a5;
          margin-bottom: 14px;
        }
        .inline-player {
          width: 100%;
          margin-bottom: 16px;
          background: var(--card-background-color, #18181b);
          color: var(--primary-text-color);
          border: 1px solid var(--divider-color, rgba(255,255,255,0.16));
          border-radius: var(--ha-card-border-radius, 16px);
          overflow: hidden;
          display: flex;
          flex-direction: column;
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28);
        }
        .player-head {
          padding: 11px 14px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          border-bottom: 1px solid var(--divider-color, rgba(255,255,255,0.1));
        }
        .player-title {
          font-weight: 600;
          font-size: 0.98rem;
        }
        .player-sub {
          font-size: 0.8rem;
          color: var(--secondary-text-color);
        }
        .clip-loading {
          position:absolute; inset:0; display:grid; place-items:center; background:#111a22;
        }
        .clip-loading img {position:absolute; inset:0; opacity:.75}
        .clip-loading button {
          position:relative; padding:12px 18px; color:white; background:#111b26e8;
          border:1px solid #ffffff66; border-radius:24px; font:inherit; cursor:pointer;
        }
        .clip-loading[hidden] {display:none}
        .clip-loading {z-index:3}
        .frame-surface {position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000}
        .clip-toggle {position:absolute;bottom:10px;left:10px;z-index:2;background:#101820df;color:white;border:1px solid #ffffff60;border-radius:22px;padding:10px 16px;font:inherit}
        .clip-toggle[hidden],.frame-surface[hidden] {display:none}
        .clip-toggle.sound {left:auto;right:10px}
        .clip-toggle.expand {left:auto;right:10px;bottom:auto;top:10px}
        .player-media {
          position:relative;
          background: #000;
          width: 100%;
          aspect-ratio: 16 / 9;
          max-height: 62vh;
          display: flex;
          align-items: center;
          justify-content: center;
          overflow: hidden;
          position: relative;
        }
        .player-media video,
        .player-media img,
        .player-media ha-camera-stream {
          width: 100%;
          height: 100%;
          object-fit: contain;
          display: block;
        }
        .player-msg {
          padding: 24px 16px;
          text-align: center;
          color: #e2e8f0;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 10px;
        }
        .player-bar {
          padding: 10px 14px;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          border-top: 1px solid var(--divider-color, rgba(255,255,255,0.1));
        }
        .player-group {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          align-items: center;
        }
        .camera-detail .topbar, .camera-detail #main { display: none; }
        #detail-head[hidden], #camera-timeline[hidden] { display: none; }
        #detail-head, .timeline-head, .timeline-nav {
          display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
        }
        #detail-head { margin-bottom: 12px; }
        #detail-head strong { font-size: 1.3rem; }
        .camera-detail .player-head, .camera-detail .player-bar [data-action="go-live"],
        .camera-detail .player-bar .event-nav, .camera-detail [data-action="close"],
        .camera-detail [data-action="close-2"], .camera-detail [data-action="events"] { display: none; }
        .camera-detail .inline-player { margin-bottom: 8px; }
        .wrap.camera-detail { display: flex; flex-direction: column; }
        .camera-detail #player-root, .camera-detail .inline-player { display: contents; }
        .camera-detail #detail-head { order: 0; }
        .camera-detail .player-media, .camera-detail .timeline-gap { order: 1; }
        .camera-detail #camera-timeline { order: 2; margin-top: 8px; }
        .camera-detail .seek-controls { order: 3; }
        .camera-detail .player-bar { order: 4; }
        .camera-detail .player-media { max-height: 65vh; }
        .camera-detail .player-bar { padding: 6px 10px; }
        #camera-timeline {
          border: 1px solid var(--divider-color, #555); border-radius: 14px;
          padding: 12px; overflow: hidden; background: var(--card-background-color);
        }
        .timeline-head, .timeline-nav { justify-content: space-between; }
        .timeline-head .timeline-nav { justify-content: flex-end; }
        .timeline-ruler {
          position: relative; overflow: hidden; height: 88px; margin: 12px 0 6px;
          background: var(--secondary-background-color, #252525);
          border-radius: 10px; touch-action: none; cursor: grab; user-select: none;
        }
        .timeline-ruler:active { cursor: grabbing; }
        .timeline-track { position: absolute; inset: 0; }
        .timeline-tick {
          position: absolute; top: 7px; transform: translateX(-50%);
          font-size: .72rem; white-space: nowrap; color: var(--secondary-text-color);
          padding-bottom: 12px; border-bottom: 1px solid var(--divider-color, #777);
        }
        .timeline-marker {
          position: absolute; top: 43px; height: 28px; border: 0; border-radius: 5px;
          background: #38bdf8; cursor: pointer; min-width: 12px;
        }
        .timeline-playhead {
          position: absolute; top: 0; bottom: 0; left: 50%; width: 2px;
          background: #f59e0b; pointer-events: none;
        }
        .timeline-status { font-size: .85rem; color: var(--secondary-text-color); margin: 6px 0 12px; }
        .timeline-gap { padding: 32px 16px; text-align: center; color: var(--secondary-text-color); }
        .timeline-nav .btn, .timeline-head .btn { min-height: 40px; }
        .seek-controls {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 10px 14px;
          color: var(--primary-text-color);
        }
        .seek-controls input {
          flex: 1;
          min-width: 40px;
          accent-color: #38bdf8;
          cursor: pointer;
        }
        .seek-controls[hidden] { display: none; }
        .seek-controls time {
          font-variant-numeric: tabular-nums;
          font-size: 0.85rem;
        }
        .seek-controls .btn, .player-bar .btn {
          min-height: 40px;
        }
        .player-kind {
          display: inline-block;
          font-size: 0.7rem;
          font-weight: 700;
          letter-spacing: 0.06em;
          padding: 4px 8px;
          border-radius: 6px;
          background: #854d0e;
          color: #fff;
        }
        .player-kind.is-live { background: #b91c1c; }
        .player-kind.is-still { background: #475569; }
        .player-title { margin: 5px 0 2px; }
        .player-head .btn { white-space: nowrap; }
        .seek-controls input { height: 40px; margin: 0; touch-action: pan-y; }
        .event-nav { order: -1; }
        .ev-card[aria-current] { outline: 3px solid var(--primary-color, #0284c7); }
        @media (max-width: 650px) {
          .seek-controls { display: grid; grid-template-columns: auto 1fr auto; padding: 0 12px 8px; gap: 0 6px; }
          .seek-controls input { grid-column: 1 / -1; grid-row: 1; width: 100%; }
          .seek-controls time { text-align: center; }
          .event-nav { width: 100%; }
          .event-nav .btn { flex: 1; padding-inline: 4px; white-space: nowrap; }
          .player-bar { padding: 8px; }
        }
        @media (max-width: 600px) {
          .wrap { padding: 8px 8px 28px; }
          .cam-grid { grid-template-columns: 1fr; }
          .events-grid { grid-template-columns: 1fr; }
          .filter-label { width: auto; min-width: 48px; }
        }
        .wrap.camera-detail {
          --ink: var(--primary-text-color, #182434);
          --muted: var(--secondary-text-color, #617184);
          --surface: var(--card-background-color, #fff);
          --line: var(--divider-color, #dfe6eb);
          max-width: 1000px; padding: 0 0 18px; background: var(--surface);
          font-variant-numeric: tabular-nums;
        }
        .camera-detail #detail-head {
          display:grid; grid-template-columns: 1fr auto 1fr; padding: 8px 12px; margin: 0; gap: 4px;
        }
        .camera-detail #detail-head strong { font-size: 1.04rem; text-align:center; }
        .camera-detail [data-detail-back] { justify-self:start; padding: 0 5px; min-height:42px; }
        .camera-detail [data-role=detail-kind] { justify-self:end; font-size:.65rem; }
        .camera-detail [hidden] { display:none !important; }
        .camera-detail .btn { background:none; border:0; color:var(--ink); font-weight:600; min-height:42px; }
        .camera-detail .btn:disabled { opacity:.38; cursor:default; }
        .camera-detail .btn:hover:not(:disabled) { background:var(--secondary-background-color,#edf3f6); }
        .camera-detail .timeline-gap {
          display:grid; place-items:center; color:#dbe5ed; background:#121c27;
          aspect-ratio:16/9; width:100%; max-height:65vh;
        }
        .camera-detail #camera-timeline { border:0; margin:0; border-radius:0; padding: 0; }
        .camera-detail .timeline-head { padding: 4px 12px; gap:4px; }
        .camera-detail .timeline-head strong { font-size:.88rem; }
        .camera-detail .timeline-head .timeline-nav { gap:0; }
        .camera-detail [data-timeline-live] { color:#fff; background:#b91c1c; padding:6px 12px; min-height:34px; border-radius:18px; }
        .camera-detail [data-timeline-live]:hover:not(:disabled) { background:#991b1b; }
        .camera-detail .timeline-ruler { margin:0; border-radius:0; height:100px; background:color-mix(in srgb,var(--ink) 6%,var(--surface)); }
        .camera-detail .timeline-track { background:linear-gradient(var(--line),var(--line)) 0 47px/100% 1px no-repeat; }
        .camera-detail .timeline-tick { top:10px; border:0; font-size:.76rem; }
        .timeline-tick::after { content:'';position:absolute; top:22px; height:16px; left:50%; border-left:1px solid var(--muted); }
        .timeline-minor { position:absolute;top:40px;height:8px;border-left:1px solid var(--muted);opacity:.55; }
        .camera-detail .timeline-marker { top:54px; height:32px; background:#0d9488; padding:0; border-radius:4px; }
        .timeline-marker[aria-current=true] { outline:2px solid var(--ink); outline-offset:2px; }
        .camera-detail .timeline-playhead { background:#f47732; }
        .timeline-playhead::before { content:''; position:absolute;top:0;left:-5px;border:6px solid transparent;border-top:9px solid #f47732; }
        .camera-detail .timeline-status { text-align:center; margin:12px 6px 2px; color:var(--ink); font-size:.88rem; }
        .camera-detail .timeline-status + .timeline-nav { padding: 0 8px 4px; }
        .camera-detail .seek-controls, .camera-detail .player-bar { border-top:1px solid var(--line); }
        .camera-detail .player-group { width:100%; justify-content:space-evenly; gap:2px; }
        .camera-detail .player-group .btn { padding:6px 4px; font-size:.78rem; display:inline-flex; align-items:center; }
        .camera-detail .player-group [data-action="events"], .camera-detail .player-bar:has([data-action="more-info"]) { display:none; }
        .camera-detail:has([data-role="live-slot"] img) .player-bar:has([data-action="more-info"]) { display:flex; }
        .camera-detail .player-group .primary { color:#0d9488; }
        @media(max-width:360px){.camera-detail #detail-head {padding:5px;} .camera-detail .timeline-head strong{font-size:.78rem;}}
        .wrap { --feed-line:var(--divider-color,#dae2e8); --feed-muted:var(--secondary-text-color,#536575); }
        .filters[hidden], #camera-history:empty {display:none}
        #camera-history {order:5;padding:8px 12px 20px}
        .feed-heading,.feed-tools,.feed-summary,.feed-item,.layouts {display:flex; align-items:center;}
        .feed-heading,.feed-tools,.feed-summary {justify-content:space-between;gap:6px;}
        .feed-heading strong {font-size:1.04rem}
        .feed-summary {font-size:.86rem;color:var(--feed-muted);min-height:36px}
        .layouts {padding:3px;background:var(--secondary-background-color,#edf2f5);border-radius:12px}
        .feed-open,.feed-star,.link,.layouts button {background:none;border:0;font:inherit;color:inherit;cursor:pointer;}
        .layouts button,.link {min-height:40px;font-weight:600;font-size:.9rem;padding:0 16px;border-radius:9px}
        .layouts [aria-pressed=true] {background:var(--card-background-color,#fff);box-shadow:0 1px 4px #0002}
        .link {color:var(--primary-color,#007d87);padding:0 4px}
        .feed-day {font-size:.93rem;margin:16px 0 4px;line-height:1.8}
        .feed-item {border-bottom:1px solid var(--feed-line);min-width:0}
        .feed-item:has([aria-current=true]), .feed-item:hover {background:color-mix(in srgb,var(--primary-color,#008577) 9%,transparent)}
        .feed-open {display:grid;flex:1;min-width:0;grid-template-columns:96px minmax(0,1fr) auto;gap:14px;text-align:left;align-items:center;padding:9px 4px;}
        .feed-image {display:grid;place-items:center;background:var(--secondary-background-color,#e3ebef);width:100%;aspect-ratio:1.65;overflow:hidden;border-radius:8px}
        .feed-image img {width:100%;height:100%;object-fit:cover;min-height:0}
        .feed-copy,.feed-clock {display:grid;gap:5px;min-width:0;font-size:.96rem}
        .feed-copy > *, .feed-clock > * {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .feed-clock {text-align:right;font-size:.88rem;font-variant-numeric:tabular-nums}
        .feed-copy span,.feed-clock span {font-size:.82rem;color:var(--feed-muted)}
        .feed-star {width:46px;min-height:52px;font-size:1.45rem;color:var(--feed-muted)}
        .feed-star[aria-pressed=true] {color:#dd9200}
        .more {margin:16px auto;display:block}
        .recent-strip {display:flex;gap:10px;overflow:auto;scroll-snap-type:x proximity;padding-bottom:12px;}
        .recent-strip .feed-item {flex:1 0 274px;scroll-snap-align:start;border:1px solid var(--feed-line);border-radius:12px;padding:0 6px;}
        .recent-strip .feed-open {grid-template-columns:68px minmax(0,1fr) auto;gap:8px}
        @media(max-width:600px){
          .feed-open {grid-template-columns:72px minmax(0,1fr) auto;gap:8px;padding:9px 1px}
          .feed-clock {font-size:.8rem}
          .feed-star {width:40px}
          .feed-copy {font-size:.91rem}
          .feed-copy span,.feed-clock span {font-size:.77rem}
          .recent-strip .feed-item {flex:0 0 min(92%,325px)}
          .topbar {padding:8px;gap:5px}
          .brand,.actions {justify-content:space-between;width:100%;gap:4px}
          .tab-btn {min-height:38px;padding:5px 8px;font-size:.84rem}
          .cam-body {flex-wrap:wrap}
          .cam-btns .btn {padding:8px}
        }

      </style>
      <div class="wrap">
        <div class="topbar">
          <div class="brand">
            <div class="title">Cameras</div>
            <div class="tabs">
              <button class="tab-btn active" id="tab-live">Watch live</button>
              <button class="tab-btn" id="tab-events">Events <span class="count-badge" id="events-count">0</span></button>
            </div>
          </div>
          <div class="actions">
            <button class="pill-btn alerts-on" id="alerts-btn"><span class="dot"></span><span id="alerts-text">Alerts On</span></button>
            <button class="pill-btn" id="refresh-btn" title="Refresh events">↻ Refresh</button>
          </div>
        </div>
        <div id="detail-head" hidden>
          <button class="btn" data-detail-back aria-label="Back to cameras">← Back</button>
          <strong data-role="detail-name"></strong>
          <span class="player-kind" data-role="detail-kind">LIVE</span>
        </div>
        <div id="player-root"></div>
        <div id="camera-timeline" hidden></div>
        <section id="camera-history"></section>
        <div id="main"></div>
      </div>
    `;

    this.shadowRoot.getElementById('tab-live').addEventListener('click', () => this._switchTab('live'));
    this.shadowRoot.querySelector('[data-detail-back]').onclick = () => this._backToGrid();
    this.shadowRoot.getElementById('tab-events').addEventListener('click', () => this._switchTab('events'));
    this.shadowRoot.getElementById('alerts-btn').addEventListener('click', () => this._toggleAlerts());
    this.shadowRoot.getElementById('refresh-btn').addEventListener('click', () => {
      this._snapshotTick = Date.now();
      this._fetchEvents();
      if (this._tab === 'live') this._refreshLiveThumbnails();
    });

    this._updateTabButtons();
    this._updateHeaderAndLive();
    this._renderMain();
  }

  _updateTabButtons() {
    const liveBtn = this.shadowRoot?.getElementById('tab-live');
    const evBtn = this.shadowRoot?.getElementById('tab-events');
    if (!liveBtn || !evBtn) return;
    liveBtn.classList.toggle('active', this._tab === 'live');
    evBtn.classList.toggle('active', this._tab === 'events');
  }

  _updateTabCounts() {
    const badge = this.shadowRoot?.getElementById('events-count');
    if (badge) badge.textContent = String(this._events.length) + (this._events.length >= this._eventLimit ? '+' : '');
  }

  _updateHeaderAndLive() {
    const btn = this.shadowRoot?.getElementById('alerts-btn');
    const txt = this.shadowRoot?.getElementById('alerts-text');
    if (btn && txt) {
      const on = this._alertsOn();
      btn.classList.toggle('alerts-on', on);
      btn.classList.toggle('alerts-off', !on);
      txt.textContent = on ? 'Alerts On' : 'Alerts Off';
    }
    if (this._tab === 'live') {
      this._renderLiveCardsState();
    }
  }

  _renderLiveCardsState() {
    if (!this._hass || !this.config || this._detailCamId) return;
    this._observeGridStreams();
  }

  _stopGridStreams() {
    this._gridObserver?.disconnect();
    this._gridObserver = null;
    this._gridVisible.clear();
    for (const stream of this._gridStreams.values()) {
      stream.element.remove();

    }
    this._gridStreams.clear();
  }

  _observeGridStreams() {
    if (!this.isConnected || this._detailCamId || this._tab !== 'live') return;
    const slots = [...this.shadowRoot.querySelectorAll('.grid-stream-slot')];
    if (!this._gridObserver && 'IntersectionObserver' in window) {
      this._gridObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const id = entry.target.dataset.gridCamera;
          if (entry.isIntersecting) this._gridVisible.add(id);
          else this._gridVisible.delete(id);
        }
        this._syncGridStreams();
      });
      slots.forEach(slot => this._gridObserver.observe(slot));
    } else if (!this._gridObserver) {
      slots.forEach(slot => this._gridVisible.add(slot.dataset.gridCamera));
    }
    if (this._hass && !customElements.get('ha-camera-stream') && !this._gridLoader) {
      this._gridLoader = Promise.resolve().then(async () => {
        if (typeof window.loadCardHelpers === 'function') {
          const helpers = await window.loadCardHelpers();
          const camera = this.config.cameras.find(c => {
            if (c.onDemand) return false;
            const state = this._hass?.states?.[c.entity]?.state;
            return state && !['off', 'unknown', 'unavailable'].includes(state);
          });
          const entity = camera?.entity || this.config.cameras.find(c => !c.onDemand)?.entity;
          if (entity) helpers.createCardElement({ type: 'picture-entity', entity, camera_view: 'live' });
        }
        await customElements.whenDefined('ha-camera-stream');
        this._syncGridStreams();
        if (this._liveCamId) this._renderLivePlayer();
      }).catch(() => { this._gridLoader = null; });
    }
    this._syncGridStreams();
  }

  _syncGridStreams() {
    const active = this.isConnected && !document.hidden && !this._detailCamId && this._tab === 'live';
    for (const [id, stream] of this._gridStreams) {
      const state = this._hass?.states?.[this._camMap?.[id]?.entity];
      if (!active || !this._gridVisible.has(id) || !state || ['off', 'unknown', 'unavailable'].includes(state.state)) {
        stream.element.remove();

        this._gridStreams.delete(id);
      } else {
        stream.element.hass = this._hass;
        stream.element.stateObj = state;
      }
    }
    if (active && customElements.get('ha-camera-stream')) {
      for (const slot of this.shadowRoot.querySelectorAll('.grid-stream-slot')) {
        const id = slot.dataset.gridCamera;
        if (this._camMap[id]?.onDemand) continue;
        const state = this._hass?.states?.[this._camMap?.[id]?.entity];
        if (!this._gridVisible.has(id) || this._gridStreams.has(id) || !state || ['off', 'unknown', 'unavailable'].includes(state.state)) continue;
        const element = document.createElement('ha-camera-stream');
        const stream = { element, status: 'Connecting' };
        this._gridStreams.set(id, stream);
        const status = value => {
          if (this._gridStreams.get(id) !== stream || stream.status === value) return;
          stream.status = value;
          element.classList.toggle('stream-ready', value === 'Live');
          this._syncGridStreams();
        };
        element.addEventListener('camera-stream-status-changed', e => {
          if (e.detail?.unavailable || e.detail?.disconnected) return status('Preview');
          if (typeof e.detail?.connecting === 'boolean') {
            return status(e.detail.connecting ? 'Connecting' : 'Live');
          }
          const value = typeof e.detail === 'string' ? e.detail : e.detail?.status;
          if (['playing', 'live', 'streaming'].includes(value)) status('Live');
          else if (['error', 'failed', 'idle', 'disconnected'].includes(value)) status('Preview');
          else if (value) status('Connecting');
        });
        element.addEventListener('error', () => status('Preview'));
        element.addEventListener('loadeddata', () => status('Live'));
        element.addEventListener('load', () => status('Live'));
        element.muted = true;
        element.controls = false;
        element.fitMode = 'cover';
        element.hass = this._hass;
        element.stateObj = state;
        slot.appendChild(element);
      }
    }
    for (const cam of this.config?.cameras || []) {
      const chip = this.shadowRoot.getElementById(`status-${cam.id}`);
      if (!chip) continue;
      const state = this._hass?.states?.[cam.entity];
      const online = state && !['off', 'unknown', 'unavailable'].includes(state.state);
      const slot = chip.parentElement.querySelector('.grid-stream-slot');
      const pic = online && state.attributes?.entity_picture;
      const image = slot.querySelector('img');
      if (!pic) {
        image?.remove();
        let fallback = slot.querySelector('.thumb-fallback');
        if (!fallback) {
          fallback = document.createElement('div');
          fallback.className = 'thumb-fallback';
          slot.prepend(fallback);
        }
        fallback.textContent = online ? 'Waiting for video' : 'Camera offline';
      } else if (!image) {
        slot.querySelector('.thumb-fallback')?.remove();
        const still = document.createElement('img');
        still.id = 'img-' + cam.id;
        still.alt = cam.name;
        still.src = pic;
        slot.prepend(still);
      }
      const label = online ? (this._gridStreams.get(cam.id)?.status || 'Preview') : 'Off / Idle';
      chip.className = `status-chip ${label === 'Live' ? 'live' : ''}`;
      chip.innerHTML = `<span class="dot"></span>${label}`;
    }
  }

  _updateLiveLastLabels() {
    if (!this.config) return;
    for (const cam of this.config.cameras) {
      const el = this.shadowRoot?.getElementById(`last-${cam.id}`);
      if (!el) continue;
      const ev = this._lastByCamera[cam.id];
      el.textContent = ev
        ? `Last: ${titleCase(ev.label)} · ${formatRelative(ev.start_time)}`
        : 'No recent events';
    }
  }

  _refreshLiveThumbnails() {
    if (!this._hass || !this.config) return;
    for (const cam of this.config.cameras) {
      const img = this.shadowRoot?.getElementById(`img-${cam.id}`);
      const st = this._hass.states[cam.entity];
      const pic = st?.attributes?.entity_picture;
      if (img && pic && this._gridVisible.has(cam.id) && this._gridStreams.get(cam.id)?.status !== 'Live') {
        const sep = pic.includes('?') ? '&' : '?';
        img.src = `${pic}${sep}_t=${this._snapshotTick}`;
      }
    }
  }

  _renderMain() {
    const main = this.shadowRoot?.getElementById('main');
    if (!main || !this.config || this._detailCamId) return;

    if (this._tab === 'live') {
      this._renderLiveView(main);
    } else {
      this._stopGridStreams();
      this._renderEventsView(main);
    }
  }

  _rows(events, compact = false) {
    let day = '';
    return events.map(ev => {
      const key = dayKey(ev.start_time);
      const heading = !compact && key !== day ? `<h3 class="feed-day">${esc(dayGroupLabel(ev.start_time))}</h3>` : '';
      day = key;
      const saved = Boolean(ev.retain_indefinitely);
      const thumb = '/api/frigate/notifications/' + encodeURIComponent(ev.id) + '/thumbnail.jpg';
      const time = formatTimeShort(ev.start_time);
      const label = titleCase(ev.label);
      const camera = this._cameraName(ev.camera);
      const length = ev.has_clip === false ? 'Snapshot' : formatDuration(ev.start_time, ev.end_time);
      return `${heading}<div class="feed-item">
        <button class="feed-open" data-ev-id="${esc(ev.id)}" ${ev.id === this._modalEventId ? 'aria-current="true"' : ''}>
          <span class="feed-image"><img loading="lazy" alt="" src="${esc(thumb)}" onerror="this.hidden=true" /></span>
          <span class="feed-copy"><strong>${esc(label)}</strong><span>${esc(camera)}</span></span>
          <span class="feed-clock"><strong>${esc(compact ? formatRelative(ev.start_time) : time)}</strong><span>${esc(length)}</span></span>
        </button>
        ${compact ? '' : `<button class="feed-star" data-star-id="${esc(ev.id)}" aria-pressed="${saved}" aria-label="${saved ? 'Unsave' : 'Save'} ${esc(label)} at ${esc(time)}">${saved ? '★' : '☆'}</button>`}
      </div>`;
    }).join('');
  }

  _renderRecent(main) {
    const root = main.querySelector('.recent');
    if (!root) return;
    const left = root.querySelector('.recent-strip')?.scrollLeft || 0;
    root.innerHTML = `<div class="feed-heading"><strong>Recent events</strong><button class="link">See all →</button></div>
      <div class="recent-strip">${this._rows(this._recent,true) || esc(this._error || (this._loading ? 'Loading…' : 'No events in the last 7 days'))}</div>`;
    root.querySelector('.recent-strip').scrollLeft = left;
    root.querySelector('.link').onclick = () => this._openCameraEvents('all');
    root.querySelectorAll('[data-ev-id]').forEach(btn => btn.onclick = () => {
      const event = this._recent.find(item => item.id === btn.dataset.evId);
      if (event) this._openCameraDetail(event.camera,event);
    });
  }

  _renderHistory() {
    const root = this.shadowRoot.getElementById('camera-history');
    if (!root || !this._detailCamId) return;
    const events = this._events.filter(ev => ev.camera === this._detailCamId);
    root.innerHTML = `<div class="feed-heading"><strong>Camera events</strong><button class="link">View all →</button></div>
      ${this._rows(events) || esc(this._historyError || (this._historyLoading ? 'Loading…' : 'No events in the last 24 hours'))}`;
    root.querySelector('.link').onclick = () => {
      const cam = this._detailCamId;
      this._historyRequest = null;
      this._detailCamId = null;
      this._setDetailLayout();
      this._tab = 'live';
      this._openCameraEvents(cam);
    };
    root.querySelectorAll('[data-ev-id]').forEach(btn => btn.onclick = () => {
      this._playTimelineEvent(btn.dataset.evId);
      this.shadowRoot.querySelector('.wrap').scrollIntoView({block:'start'});
    });
    root.querySelectorAll('[data-star-id]').forEach(btn => btn.onclick = () => this._toggleRetain(btn.dataset.starId));
  }

  _renderLiveView(main) {
    if (main.querySelector('.cam-grid')) {
      this._renderRecent(main);
      this._observeGridStreams();
      return;
    }
    const cardsHtml = this.config.cameras.filter(cam => !cam.onDemand)
      .map((cam) => {
        const st = this._hass?.states?.[cam.entity];
        const online = st && st.state !== 'unavailable' && st.state !== 'unknown' && st.state !== 'off';
        const pic = st?.attributes?.entity_picture;
        const src = pic ? `${pic}${pic.includes('?') ? '&' : '?'}_t=${this._snapshotTick}` : '';
        const lastEv = this._lastByCamera[cam.id];
        const lastText = lastEv
          ? `Last: ${titleCase(lastEv.label)} · ${formatRelative(lastEv.start_time)}`
          : 'No recent events';

        return `
          <div class="cam-card">
            <div class="thumb-wrap" data-live-cam="${esc(cam.id)}">
              <div class="grid-stream-slot" data-grid-camera="${esc(cam.id)}">
              ${src && online ? `<img id="img-${esc(cam.id)}" src="${esc(src)}" alt="${esc(cam.name)}" />` : `<div class="thumb-fallback">Camera offline</div>`}
              </div>
              <div class="status-chip ${online ? 'live' : ''}" id="status-${esc(cam.id)}">
                <span class="dot"></span>${online ? 'Connecting' : 'Off / Idle'}
              </div>
            </div>
            <div class="cam-body">
              <div>
                <div class="cam-title">${esc(cam.name)}</div>
                <div class="cam-sub" id="last-${esc(cam.id)}">${esc(lastText)}</div>
              </div>
              <div class="cam-btns">
                <button class="btn" data-events-cam="${esc(cam.id)}">Events</button>
                <button class="btn primary" data-live-cam="${esc(cam.id)}">Live</button>

              </div>
            </div>
          </div>
        `;
      })
      .join('');

    main.innerHTML = `<section class="recent"></section><div class="cam-grid">${cardsHtml}</div>`;
    this._renderRecent(main);

    main.querySelectorAll('[data-live-cam]').forEach((el) => {
      el.addEventListener('click', e => { e.stopPropagation(); this._openCameraDetail(el.dataset.liveCam); });
    });
    this._observeGridStreams();
    main.querySelectorAll('[data-events-cam]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        this._openCameraEvents(el.dataset.eventsCam);
      });
    });
  }

  _renderEventsView(main) {
    const camChips = [{ id: 'all', name: 'All' }, ...this.config.cameras]
      .map(
        (c) =>
          `<button class="chip ${this._camFilter === c.id ? 'selected' : ''}" data-filter-cam="${esc(c.id)}">${esc(c.name)}</button>`
      )
      .join('');

    const labelChips = LABEL_OPTIONS.map(
      (l) =>
        `<button class="chip ${this._labelFilter === l.id ? 'selected' : ''}" data-filter-label="${esc(l.id)}">${esc(l.name)}</button>`
    ).join('');

    const rangeChips = RANGE_OPTIONS.map(
      (r) =>
        `<button class="chip ${this._rangeFilter === r.id ? 'selected' : ''}" data-filter-range="${esc(r.id)}">${esc(r.name)}</button>`
    ).join('');

    let bodyHtml = '';
    if (this._error) {
      bodyHtml += `<div class="error-box">${esc(this._error)}</div>`;
    }

    if (this._loading && this._events.length === 0) {
      bodyHtml += `<div class="empty">Loading recorded events…</div>`;
    } else if (this._events.length === 0) {
      bodyHtml += `<div class="empty">No recorded events match these filters.</div>`;
    } else {
      const groups = [];
      let currentKey = '';
      for (const ev of this._events) {
        const k = dayKey(ev.start_time);
        if (k !== currentKey) {
          currentKey = k;
          groups.push({ title: dayGroupLabel(ev.start_time), items: [] });
        }
        groups[groups.length - 1].items.push(ev);
      }

      bodyHtml += this._eventLayout === 'list' ? this._rows(this._events) : groups
        .map((g) => {
          const cards = g.items
            .map((ev) => {
              const label = titleCase(ev.label);
              const badgeCls =
                ev.label === 'person' ? 'person' : ev.label === 'car' ? 'car' : '';
              const previewUrl = this._thumbUrl(ev);
              const thumb = `/api/frigate/notifications/${encodeURIComponent(ev.id)}/thumbnail.jpg`;
              const saved = Boolean(ev.retain_indefinitely);
              return `
                <div class="ev-card" data-ev-id="${esc(ev.id)}">
                  <div class="thumb-wrap">
                    <img src="${esc(previewUrl)}" alt="${esc(label)}" loading="lazy"
                      onerror="if(!this.dataset.fb){this.dataset.fb='1';this.src='${esc(thumb)}';}else{this.style.display='none';}" />
                    <span class="obj-badge ${badgeCls}">${esc(label)}</span>
                    <button class="star-btn ${saved ? 'saved' : ''}" data-star-id="${esc(ev.id)}" title="${saved ? 'Remove from Saved' : 'Save Forever'}">
                      ${saved ? '★' : '☆'}
                    </button>
                    <span class="dur-badge">${esc(formatDuration(ev.start_time, ev.end_time))}</span>
                  </div>
                  <div class="ev-foot">
                    <span class="ev-cam">${esc(this._cameraName(ev.camera))}</span>
                    <span class="ev-time">${esc(formatTimeShort(ev.start_time))} · ${esc(formatRelative(ev.start_time))}</span>
                  </div>
                </div>
              `;
            })
            .join('');
          return `<div class="day-heading">${esc(g.title)}</div><div class="events-grid">${cards}</div>`;
        })
        .join('');
    }

    main.innerHTML = `
      <div class="feed-tools">
        <div class="layouts">${['list','grid'].map(mode => `<button data-layout="${mode}" aria-pressed="${mode === this._eventLayout}">${titleCase(mode)}</button>`).join('')}</div>
        <button class="btn" data-filters aria-expanded="${Boolean(this._filtersOpen)}">Filters${[this._camFilter !== 'all',this._labelFilter !== 'all',this._rangeFilter !== '7d'].filter(Boolean).length ? ' •' : ''}</button>
      </div>
      <div class="filters" ${this._filtersOpen ? '' : 'hidden'}>
        <div class="filter-row"><span class="filter-label">Camera</span>${camChips}</div>
        <div class="filter-row"><span class="filter-label">Type</span>${labelChips}</div>
        <div class="filter-row"><span class="filter-label">Range</span>${rangeChips}</div>
      </div>
      <div class="feed-summary">${esc([this._camFilter === 'all' ? 'All cameras' : this._cameraName(this._camFilter),this._labelFilter === 'all' ? 'All types' : titleCase(this._labelFilter),RANGE_OPTIONS.find(r => r.id === this._rangeFilter)?.name].join(' · '))}
        ${this._camFilter !== 'all' || this._labelFilter !== 'all' || this._rangeFilter !== '7d' ? '<button class="link" data-reset>Clear</button>' : ''}</div>
      ${bodyHtml}
      ${!this._error && this._events.length >= this._eventLimit && this._eventLimit < 400 ? '<button class="btn more" data-more>Show older events</button>' : ''}
    `;
    main.querySelector('[data-more]')?.addEventListener('click', () => { this._eventLimit += 80; this._fetchEvents(true); });
    main.querySelector('[data-reset]')?.addEventListener('click', () => {
      this._camFilter = this._labelFilter = 'all';
      this._rangeFilter = '7d';
      this._fetchEvents();
    });
    main.querySelector('[data-filters]').onclick = e => {
      this._filtersOpen = !this._filtersOpen;
      main.querySelector('.filters').hidden = !this._filtersOpen;
      e.currentTarget.setAttribute('aria-expanded', String(this._filtersOpen));
    };
    main.querySelectorAll('[data-layout]').forEach(btn => btn.onclick = () => {
      this._eventLayout = btn.dataset.layout;
      this._renderMain();
    });

    main.querySelectorAll('[data-filter-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._closePlayer();
        this._camFilter = btn.dataset.filterCam;
        this._fetchEvents();
      });
    });
    main.querySelectorAll('[data-filter-label]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._closePlayer();
        this._labelFilter = btn.dataset.filterLabel;
        this._fetchEvents();
      });
    });
    main.querySelectorAll('[data-filter-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._closePlayer();
        this._rangeFilter = btn.dataset.filterRange;
        this._fetchEvents();
      });
    });
    main.querySelectorAll('[data-star-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._toggleRetain(btn.dataset.starId);
      });
    });
    main.querySelectorAll('[data-ev-id]').forEach((card) => {
      if (card.dataset.evId === this._modalEventId) card.setAttribute('aria-current', 'true');
      card.addEventListener('click', () => {
        const selected = this._events.find(e => e.id === card.dataset.evId);
        if (selected) this._openCameraDetail(selected.camera, selected);
      });
    });
  }

  _renderEventPlayer() {
    const playerRoot = this.shadowRoot?.getElementById('player-root');
    const idx = this._events.findIndex((e) => e.id === this._modalEventId);
    if (!playerRoot || idx === -1) return;

    playerRoot.querySelectorAll('video').forEach((v) => {
      try {
        v.releaseClip?.(); v.pause?.();
        v.removeAttribute?.('src');
        v.load?.();
      } catch (_) {}
    });

    this.shadowRoot.querySelectorAll('[data-ev-id]').forEach(card =>
      card.dataset.evId === this._modalEventId ? card.setAttribute('aria-current','true') : card.removeAttribute('aria-current'));
    const ev = this._events[idx];
    const camName = this._cameraName(ev.camera);
    const label = titleCase(ev.label);
    const when = new Date(ev.start_time * 1000).toLocaleString([], {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    const encodedId = encodeURIComponent(ev.id);
    const hlsUrl = `/api/frigate/notifications/${encodedId}/master.m3u8`;
    const mp4Url = `/api/frigate/notifications/${encodedId}/clip.mp4`;
    const previewUrl = this._thumbUrl(ev);
    const thumbUrl = `/api/frigate/notifications/${encodedId}/thumbnail.jpg`;
    const saved = Boolean(ev.retain_indefinitely);
    const hasPrev = idx > 0;
    const hasNext = idx < this._events.length - 1;

    playerRoot.innerHTML = `
      <div class="inline-player" role="region" aria-label="Recorded event player">
        <div class="player-head">
          <div>
            <span class="player-kind">${this._modalMode === 'video' ? 'RECORDED' : 'SNAPSHOT'}</span>
            <span class="player-sub">Event ${idx + 1} of ${this._events.length}</span>
            <div class="player-title">${esc(camName)} — ${esc(label)}</div>
            <div class="player-sub">${esc(when)} · ${esc(formatDuration(ev.start_time, ev.end_time))}</div>
          </div>
          <button class="btn" data-action="close">✕ Close</button>
        </div>
        <div class="player-media" data-role="media"></div>
        ${this._modalMode === 'video' && ev.has_clip !== false ? `
          <div class="seek-controls" hidden>
            <button class="btn" data-action="back5" aria-label="Back 5 seconds">−5s</button>
            <input type="range" min="0" max="1" step="0.1" value="0" aria-label="Seek recording">
            <time data-role="position">0:00</time>
            <button class="btn" data-action="forward5" aria-label="Forward 5 seconds">+5s</button>
          </div>` : ''}
        <div class="player-bar">
          <div class="player-group">
            <button class="btn ${saved ? 'primary' : ''}" data-action="save">${saved ? '★ Saved Forever' : '☆ Save Forever'}</button>
            ${ev.has_clip !== false ? `<a class="btn" href="${esc(mp4Url)}" download="frigate-${esc(ev.camera)}-${esc(ev.id)}.mp4">Download MP4</a>` : ''}
            ${ev.has_clip !== false ? `<button class="btn" data-action="mode">${this._modalMode === 'snapshot' ? 'Video Clip' : 'Snapshot'}</button>` : ''}
            ${ev.has_clip !== false && this._modalMode !== 'snapshot' ? `<button class="btn" data-action="preview">${this._modalMode === 'preview' ? 'Play full clip' : 'Motion preview'}</button>` : ''}
          </div>
          <div class="player-group event-nav">
            <button class="btn" data-action="prev" ${hasPrev ? '' : 'disabled'}>← Newer</button>
            <button class="btn" data-action="next" ${hasNext ? '' : 'disabled'}>Older →</button>
            <button class="btn primary" data-action="go-live">Go live</button>
          </div>
        </div>
      </div>
    `;

    const mediaSlot = playerRoot.querySelector('[data-role="media"]');
    if (this._modalMode === 'preview') {
      const img = new Image();
      img.alt = 'Animated preview · ' + camName;
      img.onerror = () => { img.onerror = null; img.src = previewUrl; img.alt = 'Event snapshot'; };
      img.src = '/api/frigate/notifications/' + encodedId + '/event_preview.gif';
      mediaSlot.append(img);
      playerRoot.querySelector('.player-kind').textContent = 'MOTION PREVIEW';
    } else if (this._modalMode === 'video' && ev.has_clip !== false) {
      const video = document.createElement('video');
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      video.controls = !ios;
      video.defaultMuted = true;
      video.setAttribute('playsinline','');
      video.setAttribute('webkit-playsinline','');
      video.playsInline = true;
      video.autoplay = true;
      video.muted = true;
      video.preload = 'auto';
      const supportsNativeHls = Boolean(
        video.canPlayType && video.canPlayType('application/vnd.apple.mpegurl')
      );
      mediaSlot.appendChild(video);
      // Show decoded pixels directly on iOS instead of relying on WKWebView's video layer.
      const surface = document.createElement('canvas');
      surface.hidden = true;
      surface.className = 'frame-surface';
      const ctx = surface.getContext('2d', {alpha:false});
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'clip-toggle';
      toggle.hidden = true;
      const togglePlayback = () => {
        if (!video.paused && !video.ended) return video.pause();
        if (video.ended) video.currentTime = 0;
        video.play().catch(() => { toggle.textContent = 'Play'; });
      };
      toggle.onclick = surface.onclick = togglePlayback;
      const sound = toggle.cloneNode(false);
      sound.classList.add('sound');
      sound.textContent = 'Unmute';
      sound.onclick = () => {
        video.muted = !video.muted;
        sound.textContent = video.muted ? 'Unmute' : 'Mute';
      };
      const expand = toggle.cloneNode(false);
      expand.classList.add('expand');
      expand.textContent = 'Full screen';
      expand.onclick = () => {
        if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
        else mediaSlot.requestFullscreen?.().catch(() => {});
      };
      if (ios) mediaSlot.append(surface, toggle, sound, expand);
      const controls = playerRoot.querySelector('.seek-controls');
      const cover = document.createElement('div');
      cover.className = 'clip-loading';
      cover.innerHTML = `<img alt="" src="${esc(previewUrl)}"><button type="button" disabled>Loading clip…</button>`;
      mediaSlot.append(cover);
      cover.querySelector('img').onerror = function () {
        this.onerror = null;
        this.src = thumbUrl;
      };
      const action = cover.querySelector('button');
      // Frigate's master can report hundreds of fps. Use its media playlist directly.
      const sources = ios ? [...(supportsNativeHls ? ['hls'] : []), 'direct', 'buffer']
        : ['buffer', 'direct', ...(supportsNativeHls ? ['hls'] : [])];
      let paintId, lastPaint = -1;
      let attempt = 0, timer, controller, objectUrl, released = false;
      let resume = this._pendingSeek || 0;
      this._pendingSeek = null;
      const clearSource = () => {
        clearTimeout(timer);
        cancelAnimationFrame(paintId);
        lastPaint = -1;
        surface.hidden = toggle.hidden = sound.hidden = expand.hidden = true;
        controller?.abort();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      };
      video.releaseClip = () => {
        released = true;
        ++attempt;
        clearSource();
      };
      const next = async () => {
        if (released) return;
        const token = ++attempt;
        clearSource();
        const source = sources.shift();
        controls.hidden = true;
        cover.hidden = false;
        action.disabled = true;
        action.textContent = token === 1 ? 'Loading clip…' : 'Trying another format…';
        video.pause();
        video.removeAttribute('src');
        video.load();
        if (!source) {
          if (ios) {
            this._modalMode = 'preview';
            this._renderEventPlayer();
            return;
          }
          action.textContent = 'Video unavailable · Retry';
          action.disabled = false;
          action.onclick = () => this._renderEventPlayer();
          const kind = playerRoot.querySelector('.player-kind');
          if (kind) kind.textContent = 'SNAPSHOT';
          this._paintTimeline();
          return;
        }
        controller = new AbortController();
        const {signal} = controller;
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (!signal.aborted && !video.ended) next();
          }, ios ? 5500 : 10000);
        };
        arm();
        let src = mp4Url;
        if (source === 'hls') {
          try {
            const response = await fetch(hlsUrl, {signal});
            if (!response.ok) throw Error('No playlist');
            const variant = (await response.text()).split(/\r?\n/).find(s => /^index[-\w]*\.m3u8$/.test(s));
            if (!variant) throw Error('No local media playlist');
            src = hlsUrl.replace('master.m3u8', variant);
          } catch {
            if (!signal.aborted) return next();
            return;
          }
        }
        if (source === 'buffer') {
          try {
            const response = await fetch(mp4Url, {signal});
            if (!response.ok) {
              if ([400,404,410].includes(response.status)) sources.splice(0,1);
              throw Error('No MP4');
            }
            const reader = response.body.getReader();
            const chunks = [];
            let bytes = 0;
            while (!signal.aborted) {
              const {done,value} = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > 64 * 1024 * 1024) {
                if (supportsNativeHls) sources.reverse();
                return next();
              }
              chunks.push(value);
            }
            if (signal.aborted) return;
            src = objectUrl = URL.createObjectURL(new Blob(chunks,{type:'video/mp4'}));
          } catch {
            if (!signal.aborted) return next();
            return;
          }
        }
        if (signal.aborted || token !== attempt) return;
        const listen = (name,fn) => video.addEventListener(name,fn,{signal});
        listen('error',next);
        listen('loadedmetadata', () => {
          if (resume && Number.isFinite(video.duration) && video.duration > 0)
            video.currentTime = Math.min(resume, Math.max(0, video.duration - 0.1));
        });
        listen('waiting', () => { if (!video.paused) arm(); });
        listen('pause', () => { if (cover.hidden) clearTimeout(timer); });
        const paint = () => {
          if (signal.aborted || video.readyState < 2 || !video.videoWidth ||
              video.currentTime <= 0 || video.currentTime === lastPaint) return;
          if (ios || !cover.hidden) {
            const w = ios ? Math.min(video.videoWidth,1280) : 48;
            const h = Math.max(1,Math.round(w*video.videoHeight/video.videoWidth));
            if (surface.width !== w || surface.height !== h) {
              surface.width = w; surface.height = h;
            }
            try {
              ctx.drawImage(video,0,0,w,h);
              if (!cover.hidden) {
                // A running audio clock or loaded metadata does not prove video decoded.
                const row = ctx.getImageData(0,Math.floor(h/2),w,1).data;
                if (!row.some((v,i) => i%4 !== 3 && v > 8)) return;
              }
            } catch {
              if (ios) return;
            }
          }
          resume = lastPaint = video.currentTime;
          cover.hidden = true;
          clearTimeout(timer);
          if (ios) {
            surface.hidden = toggle.hidden = sound.hidden = false;
            expand.hidden = !video.webkitEnterFullscreen && !mediaSlot.requestFullscreen;
            toggle.textContent = video.ended ? 'Replay' : video.paused ? 'Play' : 'Pause';
          }
        };
        const animate = () => {
          if (signal.aborted) return;
          paint();
          if (!video.paused && !video.ended) paintId = requestAnimationFrame(animate);
        };
        listen('playing', () => {
          if (ios) { cancelAnimationFrame(paintId); animate(); }
        });
        listen('timeupdate', paint);
        listen('seeked', paint);
        listen('pause', () => { toggle.textContent = 'Play'; });
        listen('ended', () => {
          if (!cover.hidden) { next(); return; }
          toggle.textContent = 'Replay';
        });
        const play = () => {
          arm();
          video.play().catch(err => {
            if (signal.aborted || err.name === 'AbortError') return;
            if (err.name !== 'NotAllowedError') return next();
            clearTimeout(timer);
            action.textContent = '▶ Tap to play';
            action.disabled = false;
            action.onclick = play;
          });
        };
        video.src = src;
        play();
      };
      const range = controls.querySelector('input');
      const position = controls.querySelector('time');
      const formatPosition = seconds => {
        const n = Math.max(0, Math.floor(seconds || 0));
        return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
      };
      const sync = () => {
        const ready = Number.isFinite(video.duration) && video.duration > 0;
        controls.hidden = !ready;
        if (!ready) return;
        range.max = String(video.duration);
        range.value = String(video.currentTime);
        position.textContent = `${formatPosition(video.currentTime)} / ${formatPosition(video.duration)}`;
      };
      const seek = seconds => {
        if (!Number.isFinite(video.duration)) return;
        video.currentTime = Math.min(video.duration, Math.max(0, seconds));
        sync();
      };
      video.addEventListener('loadedmetadata', sync);
      video.addEventListener('durationchange', sync);
      video.addEventListener('timeupdate', sync);
      if (this._detailCamId) {
        let lastSecond = -1;
        video.addEventListener('timeupdate', () => {
          if (this._timelineDragging || this._modalEventId !== ev.id) return;
          const second = Math.floor(video.currentTime);
          if (second === lastSecond) return;
          lastSecond = second;
          this._timelineTime = ev.start_time + video.currentTime;
          this._paintTimeline();
        });
      }
      range.addEventListener('input', () => seek(Number(range.value)));
      controls.querySelector('[data-action="back5"]').addEventListener('click', () => seek(video.currentTime - 5));
      controls.querySelector('[data-action="forward5"]').addEventListener('click', () => seek(video.currentTime + 5));
      next();
    } else {
      const img = document.createElement('img');
      img.src = previewUrl;
      img.alt = label;
      img.addEventListener('error', () => {
        if (!img.dataset.fb) {
          img.dataset.fb = '1';
          img.src = thumbUrl;
        }
      });
      mediaSlot.appendChild(img);
    }

    playerRoot.querySelector('[data-action="close"]')?.addEventListener('click', () => this._closePlayer());
    playerRoot.querySelector('[data-action="preview"]')?.addEventListener('click', () => {
      this._modalMode = this._modalMode === 'preview' ? 'video' : 'preview';
      this._renderEventPlayer();
    });
    playerRoot.querySelector('[data-action="save"]')?.addEventListener('click', () => this._toggleRetain(ev.id));
    playerRoot.querySelector('[data-action="mode"]')?.addEventListener('click', () => {
      this._modalMode = this._modalMode === 'snapshot' ? 'video' : 'snapshot';
      this._renderEventPlayer();
    });
    playerRoot.querySelector('[data-action="prev"]')?.addEventListener('click', () => this._stepModal(-1));
    playerRoot.querySelector('[data-action="next"]')?.addEventListener('click', () => this._stepModal(1));
    playerRoot.querySelector('[data-action="go-live"]')?.addEventListener('click', () => this._openLivePlayer(ev.camera));
    if (this._detailCamId) this._paintTimeline();
    else playerRoot.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }

  _renderLivePlayer() {
    const playerRoot = this.shadowRoot?.getElementById('player-root');
    const cam = this._camMap?.[this._liveCamId];
    if (!playerRoot || !cam || !this._hass) return;
    const stateObj = this._hass.states[cam.entity];
    const online = stateObj && !['unavailable', 'unknown', 'off'].includes(stateObj.state);
    const streaming = online && customElements.get('ha-camera-stream');
    const still = online && stateObj.attributes?.entity_picture;

    playerRoot.innerHTML = `
      <div class="inline-player" role="region" aria-label="Live camera player">
        <div class="player-head">
          <div>
            <span class="player-kind ${streaming ? 'is-live' : 'is-still'}">${streaming ? 'LIVE' : still ? 'PREVIEW' : 'OFFLINE'}</span>
            <div class="player-title">${esc(cam.name)}</div>
            <div class="player-sub">${streaming ? 'Live stream via Home Assistant' : still ? 'Still image · Open camera for live video' : 'Stream unavailable'}</div>
          </div>
          <button class="btn" data-action="close">✕ Close</button>
        </div>
        <div class="player-media" data-role="live-slot"></div>
        <div class="player-bar">
          <div class="player-group">
            <button class="btn" data-action="events">View ${esc(cam.name)} Events</button>
            <button class="btn" data-action="more-info">Open camera</button>
          </div>
          <button class="btn" data-action="close-2">Close</button>
        </div>
      </div>
    `;

    const slot = playerRoot.querySelector('[data-role="live-slot"]');
    if (streaming) {
      const stream = document.createElement('ha-camera-stream');
      stream.hass = this._hass;
      stream.stateObj = stateObj;
      stream.controls = true;
      stream.muted = true;
      slot.appendChild(stream);
    } else if (still) {
      const img = document.createElement('img');
      img.src = stateObj.attributes.entity_picture;
      img.alt = cam.name;
      slot.appendChild(img);
    } else {
      slot.innerHTML = '<div class="thumb-fallback">Camera is currently offline</div>';
    }

    playerRoot.querySelector('[data-action="close"]')?.addEventListener('click', () => this._closePlayer());
    playerRoot.querySelector('[data-action="close-2"]')?.addEventListener('click', () => this._closePlayer());
    playerRoot.querySelector('[data-action="events"]')?.addEventListener('click', () => {
      const id = cam.id;
      this._closePlayer();
      this._openCameraEvents(id);
    });
    playerRoot.querySelector('[data-action="more-info"]')?.addEventListener('click', () => {
      if (!this._detailCamId) this._closePlayer();
      this.dispatchEvent(
        new CustomEvent('hass-more-info', {
          bubbles: true,
          composed: true,
          detail: { entityId: cam.entity },
        })
      );
    });
    if (this._detailCamId) this._paintTimeline();
    else playerRoot.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
}

customElements.define('cameras-dashboard-card', CamerasDashboardCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: 'cameras-dashboard-card',
  name: 'Cameras Dashboard Card',
  description: 'Clean Wyze/Ring-style Live & Events browser for Frigate cameras.',
});
