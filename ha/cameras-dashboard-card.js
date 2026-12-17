// Custom Home Assistant Lovelace card for Frigate cameras & recorded events.
// Clean Wyze/Ring-style Live + Events browser backed by Frigate's HA WebSocket API
// (`frigate/events/get`, `frigate/event/retain`) and notification HTTP proxy endpoints.
// Works locally and remotely via Nabu Casa using Home Assistant's own auth session.
//
// Deployed to /config/www/cameras-dashboard-card.js via ./deploy.sh and registered as
// /local/cameras-dashboard-card.js?v=N (bump N in HA Dashboard Resources after edits).

const DEFAULT_CAMERAS = [
  { id: 'driveway_cam', entity: 'camera.driveway_cam', name: 'Driveway' },
  { id: 'front_yard_cam', entity: 'camera.front_yard_cam', name: 'Front Yard' },
  { id: 'backyard_cam', entity: 'camera.backyard_cam', name: 'Backyard' },
  { id: 'backyard_cam_2', entity: 'camera.backyard_cam_2', name: 'Backyard 2' },
  { id: 'liams_room', entity: 'camera.liams_room', name: "Liam's Room" },
];

const LABEL_OPTIONS = [
  { id: 'all', name: 'All' },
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
  const mins = Math.floor(diffSec / 60);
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
    this._camFilter = 'all';
    this._labelFilter = 'all';
    this._rangeFilter = '7d';
    this._events = [];
    this._lastByCamera = {};
    this._loading = false;
    this._error = '';
    this._modalEventId = null;
    this._modalMode = 'video'; // 'video' | 'snapshot'
    this._liveCamId = null;
    this._snapshotTick = Date.now();
    this._lastStateKey = '';
    this._initialLoaded = false;
    this._onKeyDown = (e) => {
      if (e.key === 'Escape') {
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
    this._tickTimer = window.setInterval(() => {
      if (this._tab === 'live' && !this._liveCamId && !this._modalEventId && !document.hidden) {
        this._snapshotTick = Date.now();
        this._refreshLiveThumbnails();
      }
    }, 4000);
  }

  disconnectedCallback() {
    document.removeEventListener('keydown', this._onKeyDown);
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    this._closePlayer();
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

  async _fetchEvents() {
    if (!this._hass || !this.config) return;
    const request = this._eventRequest = Symbol();
    this._loading = true;
    this._error = '';
    this._renderMain();

    const msg = {
      type: 'frigate/events/get',
      instance_id: this.config.instance_id,
      limit: 80,
    };

    if (this._camFilter !== 'all') {
      msg.cameras = [this._camFilter];
    }
    if (this._labelFilter !== 'all') {
      msg.labels = [this._labelFilter];
    }
    if (this._rangeFilter === 'today') {
      msg.after = startOfTodayEpoch();
    } else if (this._rangeFilter === '7d') {
      msg.after = Math.floor(Date.now() / 1000) - 7 * 86400;
    } else if (this._rangeFilter === 'saved') {
      msg.favorites = true;
    }

    try {
      const res = await this._hass.callWS(msg);
      if (request !== this._eventRequest) return;
      const list = typeof res === 'string' ? JSON.parse(res) : Array.isArray(res) ? res : [];
      this._events = list;

      // Keep "last event per camera" updated whenever querying across all cameras/labels
      if (this._camFilter === 'all' && this._labelFilter === 'all' && this._rangeFilter !== 'saved') {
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
      if (this._rangeFilter === 'saved' && !nextRetain) {
        this._events = this._events.filter((e) => e.id !== eventId);
        if (this._modalEventId === eventId) {
          this._closePlayer();
        }
      }
      this._renderMain();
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
    this._updateTabButtons();
    this._renderMain();
  }

  _openCameraEvents(camId) {
    this._closePlayer();
    this._camFilter = camId;
    this._tab = 'events';
    this._updateTabButtons();
    this._fetchEvents();
  }

  _openEventPlayer(eventId) {
    const ev = this._events.find((e) => e.id === eventId);
    if (!ev) return;
    this._liveCamId = null;
    this._modalEventId = eventId;
    this._modalMode = ev.has_clip === false ? 'snapshot' : 'video';
    this._renderEventPlayer();
  }

  _openLivePlayer(camId) {
    this._closePlayer();
    this._tab = 'live';
    this._updateTabButtons();
    this._renderMain();
    this._modalEventId = null;
    this._liveCamId = camId;
    this._renderLivePlayer();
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
        .player-media {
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
      </style>
      <div class="wrap">
        <div class="topbar">
          <div class="brand">
            <div class="title">Cameras</div>
            <div class="tabs">
              <button class="tab-btn active" id="tab-live">Watch live</button>
              <button class="tab-btn" id="tab-events">Recorded events <span class="count-badge" id="events-count">0</span></button>
            </div>
          </div>
          <div class="actions">
            <button class="pill-btn alerts-on" id="alerts-btn"><span class="dot"></span><span id="alerts-text">Alerts On</span></button>
            <button class="pill-btn" id="refresh-btn" title="Refresh events">↻ Refresh</button>
          </div>
        </div>
        <div id="player-root"></div>
        <div id="main"></div>
      </div>
    `;

    this.shadowRoot.getElementById('tab-live').addEventListener('click', () => this._switchTab('live'));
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
    if (badge) badge.textContent = String(this._events.length);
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
    if (!this._hass || !this.config) return;
    for (const cam of this.config.cameras) {
      const chip = this.shadowRoot?.getElementById(`status-${cam.id}`);
      if (!chip) continue;
      const st = this._hass.states[cam.entity];
      const online = st && st.state !== 'unavailable' && st.state !== 'unknown' && st.state !== 'off';
      chip.className = `status-chip ${online ? 'live' : ''}`;
      chip.innerHTML = `<span class="dot"></span>${online ? 'Preview' : 'Off / Idle'}`;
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
      if (img && pic) {
        const sep = pic.includes('?') ? '&' : '?';
        img.src = `${pic}${sep}_t=${this._snapshotTick}`;
      }
    }
  }

  _renderMain() {
    const main = this.shadowRoot?.getElementById('main');
    if (!main || !this.config) return;

    if (this._tab === 'live') {
      this._renderLiveView(main);
    } else {
      this._renderEventsView(main);
    }
  }

  _renderLiveView(main) {
    const cardsHtml = this.config.cameras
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
              ${src ? `<img id="img-${esc(cam.id)}" src="${esc(src)}" alt="${esc(cam.name)}" />` : `<div class="thumb-fallback">Camera offline</div>`}
              <div class="status-chip ${online ? 'live' : ''}" id="status-${esc(cam.id)}">
                <span class="dot"></span>${online ? 'Preview' : 'Off / Idle'}
              </div>
            </div>
            <div class="cam-body">
              <div>
                <div class="cam-title">${esc(cam.name)}</div>
                <div class="cam-sub" id="last-${esc(cam.id)}">${esc(lastText)}</div>
              </div>
              <div class="cam-btns">
                <button class="btn primary" data-live-cam="${esc(cam.id)}">Watch Live</button>
                <button class="btn" data-events-cam="${esc(cam.id)}">Events</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    main.innerHTML = `<div class="cam-grid">${cardsHtml}</div>`;

    main.querySelectorAll('[data-live-cam]').forEach((el) => {
      el.addEventListener('click', () => this._openLivePlayer(el.dataset.liveCam));
    });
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

      bodyHtml += groups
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
      <div class="filters">
        <div class="filter-row"><span class="filter-label">Camera</span>${camChips}</div>
        <div class="filter-row"><span class="filter-label">Type</span>${labelChips}</div>
        <div class="filter-row"><span class="filter-label">Range</span>${rangeChips}</div>
      </div>
      ${bodyHtml}
    `;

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
      card.addEventListener('click', () => this._openEventPlayer(card.dataset.evId));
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
            ${ev.has_clip !== false ? `<button class="btn" data-action="mode">${this._modalMode === 'video' ? 'Snapshot' : 'Video Clip'}</button>` : ''}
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
    if (this._modalMode === 'video' && ev.has_clip !== false) {
      const video = document.createElement('video');
      video.controls = true;
      video.playsInline = true;
      video.autoplay = true;
      video.muted = true;
      video.preload = 'auto';
      video.poster = previewUrl;
      const supportsNativeHls = Boolean(
        video.canPlayType && video.canPlayType('application/vnd.apple.mpegurl')
      );
      // HA may return HTTP 200 for a Range request. Chrome then reports
      // a zero-length seekable window. A local object URL supports seeking.
      const controller = new AbortController();
      let objectUrl;
      video.releaseClip = () => {
        controller.abort();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
      const loadMp4 = async () => {
        const signal = controller.signal;
        video.setAttribute('aria-busy', 'true');
        try {
          const response = await fetch(mp4Url, { signal });
          if (!response.ok) throw Error('Clip unavailable');
          const reader = response.body.getReader();
          const chunks = [];
          let bytes = 0;
          while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > 64 * 1024 * 1024) {
              await reader.cancel();
              if (!signal.aborted) video.src = mp4Url;
              return;
            }
            chunks.push(value);
          }
          if (signal.aborted) return;
          objectUrl = URL.createObjectURL(new Blob(chunks, { type: 'video/mp4' }));
          video.src = objectUrl;
        } catch {
          if (!signal.aborted) video.src = mp4Url;
        } finally {
          video.removeAttribute('aria-busy');
        }
      };
      if (supportsNativeHls) video.src = hlsUrl;
      else loadMp4();

      let triedFallback = false;
      video.addEventListener('error', () => {
        if (!triedFallback && video.src.includes('master.m3u8')) {
          triedFallback = true;
          loadMp4();
          return;
        }
        controls.hidden = true;
        mediaSlot.innerHTML = `
          <div class="player-msg">
            <div>Video preview could not play in this browser.</div>
            <div class="player-group">
              <a class="btn primary" href="${esc(mp4Url)}" target="_blank" rel="noopener">Open MP4</a>
              <button class="btn" data-action="fallback-snap">View Snapshot</button>
            </div>
          </div>
        `;
        mediaSlot.querySelector('[data-action="fallback-snap"]')?.addEventListener('click', () => {
          this._modalMode = 'snapshot';
          this._renderEventPlayer();
        });
      });

      mediaSlot.appendChild(video);
      const controls = playerRoot.querySelector('.seek-controls');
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
      range.addEventListener('input', () => seek(Number(range.value)));
      controls.querySelector('[data-action="back5"]').addEventListener('click', () => seek(video.currentTime - 5));
      controls.querySelector('[data-action="forward5"]').addEventListener('click', () => seek(video.currentTime + 5));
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
    playerRoot.querySelector('[data-action="save"]')?.addEventListener('click', () => this._toggleRetain(ev.id));
    playerRoot.querySelector('[data-action="mode"]')?.addEventListener('click', () => {
      this._modalMode = this._modalMode === 'video' ? 'snapshot' : 'video';
      this._renderEventPlayer();
    });
    playerRoot.querySelector('[data-action="prev"]')?.addEventListener('click', () => this._stepModal(-1));
    playerRoot.querySelector('[data-action="next"]')?.addEventListener('click', () => this._stepModal(1));
    playerRoot.querySelector('[data-action="go-live"]')?.addEventListener('click', () => this._openLivePlayer(ev.camera));
    playerRoot.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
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
      this._closePlayer();
      this.dispatchEvent(
        new CustomEvent('hass-more-info', {
          bubbles: true,
          composed: true,
          detail: { entityId: cam.entity },
        })
      );
    });
    playerRoot.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
}

customElements.define('cameras-dashboard-card', CamerasDashboardCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: 'cameras-dashboard-card',
  name: 'Cameras Dashboard Card',
  description: 'Clean Wyze/Ring-style Live & Events browser for Frigate cameras.',
});
