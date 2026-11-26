// Game screen controller: lobby wait, round play, end screen.
import * as api from './api.js';
import { LoopPlayer, decode, getCtx, unlock } from './audio.js';
import { h, clear } from './dom.js';
import { InstrumentPanel, ensureTracks, holdButton, loadPresets, newTrack } from './editor.js';
import { LiveSequencer } from './live.js';
import { StreamPlayer } from './stream.js';
import { PatternEditor } from './pattern.js';
import { helpButton } from './help.js';
import { downloadBlob, downloadText } from './download.js';
import { menuButton } from './menu.js';
import { renderSong } from './offline.js';
import { sceneFile } from './scene.js';
import { icon } from './icons.js';
import { Spectrum } from './spectrum.js';
import { saveNick, tidyNick, MAX_NICK } from './nick.js';
import { SongDialog, downloadGameScene } from './song-dialog.js';

/** Local date and time for file names: 20261119-1432. */
const fileStamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};

const fmtTime = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The most tracks a player can have in an unlimited session (the server enforces the same ceiling). */
const MAX_UNLIMITED_TRACKS = 64;
/** The tempo range (the server enforces the same). */
const MIN_BPM = 40;
const MAX_BPM = 240;
/** The longest freeform song, in bars (the server enforces the same). */
const MAX_FREEFORM_BARS = 256;

export class Game {
  /** @param {HTMLElement} root @param {{sid:string,seat:string|null,host:string|null,onLeave:()=>void}} o */
  constructor(root, o) {
    this.root = root;
    this.sid = o.sid;
    this.seat = o.seat;
    this.host = o.host;
    this.onLeave = o.onLeave;
    this.onKicked = o.onKicked;
    this.token = o.seat || o.host;
    this.st = null;
    this.orders = { instruments: [], lanes: [] };
    this.ready = false;
    this.dirty = false;
    this.errors = [];
    this.view = null;
    // Playback of this seat's draft (the preview) and, in a game, of the last round's band. Normally the streaming
    // player plays both (the server's renderer running in a worker, see stream.js): the band from the parts the
    // players committed, with this seat's draft in place of its own committed part while previewing. A page that
    // cannot stream (not cross-origin isolated) falls back to the browser's own voices for the draft (live.js) over the
    // server's rendered band mix (this.mixPlayer, which exists only then).
    const seat = () => this.st.you?.seat_index ?? 0;
    this.draftPart = () => ({ instruments: this.orders.instruments, lanes: this.orders.lanes.filter((l) => this.isAudible(l.instrument)) });
    this.stream = StreamPlayer.supported;
    this.band = null; // streaming: the parts of the last resolved round ({seat, orders}), from the server
    this.mixPlayer = this.stream ? null : new LoopPlayer();
    this.livePlayer = this.stream
      ? new StreamPlayer({ config: () => this.st.config, parts: () => this.streamParts() })
      : new LiveSequencer({ config: () => this.st.config, seat, part: this.draftPart });
    this.livePlayer.warm?.();
    this.previewOn = true; // your own draft plays along by default
    // Whether the previous round's band mix plays in the background (when there is one).
    this.playMix = true;
    try { this.playMix = localStorage.getItem('playPrevRound') !== '0'; } catch {}
    // Local-only listening state per track (keyed by instrument id). Never part of the orders, so it can't be committed.
    this.muted = new Set();
    this.loop = null; // loop region {from, to} (rows, inclusive) chosen on the bar numbers; null: play the whole song
    this.solo = new Set();
    this.playing = false;
    this.mixRound = null;
    this.mixLoading = null;
    this.queue = Promise.resolve();
    this.saveT = null;
    this.firstOpen = true;
    this.refs = {};
    this.dead = false;
  }

  async start() {
    // Space plays and stops from anywhere on the game screen, unless it is typing into a field, something else has
    // already used it (the beat grid, a hold-to-preview button) or a dialog is open over the page.
    this.onSpaceKey = (e) => {
      if (e.key !== ' ' || e.repeat || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (this.view !== 'game' || this.dead) return;
      const t = e.target;
      const typing = t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT'
        || (t.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color'].includes(t.type));
      if (typing || document.querySelector('dialog[open]:modal')) return;
      e.preventDefault(); // not also a click on the focused button
      this.togglePlay();
    };
    document.addEventListener('keydown', this.onSpaceKey);
    this.presets = await loadPresets();
    try {
      await this.refresh(true);
    } catch (e) {
      this.fatal(e);
      return;
    }
    if (this.freeform && this.st.phase === 'lobby' && this.host) { // a freeform session has no lobby: begin at once
      try {
        await api.start(this.sid, this.host);
        await this.refresh(true);
      } catch (e) {
        this.fatal(e);
        return;
      }
    }
    this.connect();
    this.tickT = setInterval(() => this.tick(), 250);
    const frame = () => {
      if (this.dead) return;
      this.updatePlayhead();
      requestAnimationFrame(frame);
    };
    frame();
  }

  destroy() {
    this.closeRoundDialog();
    this.dead = true;
    this.spectrum?.destroy();
    if (this.onFullscreen) document.removeEventListener('fullscreenchange', this.onFullscreen);
    if (this.onSpaceKey) document.removeEventListener('keydown', this.onSpaceKey);
    this.es?.close();
    clearInterval(this.tickT);
    clearTimeout(this.saveT);
    this.mixPlayer?.stop();
    this.livePlayer.stop();
    this.livePlayer.destroy?.();
    this.panel?.destroy();
    this.pattern?.destroy();
  }

  fatal(e) {
    clear(this.root).append(
      h('div.card', h('h2', 'Cannot open session'), h('p', e.message || String(e)),
        h('button', { onclick: () => this.onLeave() }, 'Back')));
  }

  // ------------------------------------------------------------ data flow

  async refresh(first = false) {
    const st = await api.getState(this.sid, this.token);
    if (this.dead) return; // removed from the session (or left) while this was on its way
    this.st = st;
    if (first && st.you?.orders) {
      this.orders = { instruments: st.you.orders.instruments ?? [], lanes: st.you.orders.lanes ?? [] };
    }
    this.ready = !!st.you?.ready;
    this.render();
    if (st.latest_mix != null && st.latest_mix !== this.mixRound) this.loadMix(st.latest_mix);
    else if (st.latest_mix == null && this.mixRound != null) this.clearMix(); // the first round was voted down
    if (this.dirty && this.canEdit()) this.scheduleSave(50);
  }

  connect() {
    const es = new EventSource(api.eventsUrl(this.sid, this.token));
    this.es = es;
    const on = (name, fn) => es.addEventListener(name, (e) => fn(JSON.parse(e.data || '{}')));
    on('seat_count', (d) => { this.st.seat_count = d.count; this.updateTop(); this.updateLobby(); });
    on('ready_count', (d) => { this.st.ready_count = d.ready; this.st.eligible_count = d.total; this.updateTop(); });
    on('players', (d) => this.applyPlayers(d.players));
    on('config', (d) => { // freeform: the song's length or tempo changed (another tab, or this one)
      this.applyBars(d.bars);
      if (d.bpm != null) this.applyBpm(d.bpm);
    });
    on('round_opened', () => this.refresh().catch(() => {}));
    on('round_resolved', (d) => { this.loadMix(d.n); this.showRoundDialog(d.n); this.refresh().catch(() => {}); }); // the state has the vote, if any
    on('votes', (d) => {
      if (this.st.round?.n === d.n) this.st.round.vote = { cast: d.cast, total: d.total };
      this.updateTop();
      this.updateCommit();
      this.updateRoundDialog();
    });
    on('vote_result', (d) => { this.voteResult = d; this.updateRoundDialog(); }); // the next round's opening follows
    on('session_ended', () => this.refresh().catch(() => {}));
    on('song_ready', () => this.refresh().catch(() => {}));
    on('resync', () => this.refresh().catch(() => {}));
    es.onopen = () => {
      if (this.firstOpen) this.firstOpen = false;
      else this.refresh().catch(() => {});
    };
  }

  /** Round `n` has been played: load its band (streaming: its parts, to render here; else: the server's mix). */
  async loadMix(n) {
    if (n === this.mixRound || this.mixLoading === n) return;
    this.mixLoading = n;
    this.mixWanted = n;
    try {
      const band = this.stream ? await api.fetchRoundParts(this.sid, this.token, n) : await decode(await api.fetchMix(this.sid, this.token, n));
      if (this.mixWanted === n) { // the latest asked for (a round voted down makes the band go back to the one before)
        this.mixRound = n;
        if (this.stream) {
          this.band = band;
          this.livePlayer.changed();
        } else {
          this.mixPlayer.setBuffer(band);
        }
        this.updateMix();
      }
    } catch (e) {
      console.warn(e);
    } finally {
      this.mixLoading = null;
    }
  }

  /** No band any more: the only round played was voted down. */
  clearMix() {
    if (!this.previewOn) this.togglePreview(); // with no band, your own part is all there is to hear
    this.mixRound = null;
    this.mixWanted = null;
    this.band = null;
    if (this.stream) this.livePlayer.changed();
    else {
      this.mixPlayer?.stop();
      this.mixPlayer?.setBuffer(null);
    }
    this.updateMix();
  }

  // ------------------------------------------------------------ editing

  canEdit() {
    const r = this.st?.round;
    return !!r && r.state === 'open' && !!this.st.you?.eligible;
  }

  enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /**
   * What the streaming player plays: the last round's band (when "Previous round" is on and no track is soloed), with
   * this seat's committed part replaced by the draft while previewing; and the draft.
   */
  streamParts() {
    const mine = this.st.you?.seat_index ?? 0;
    const parts = [];
    if (this.band && this.playMix && !this.solo.size) {
      for (const p of this.band) if (p.seat !== mine || !this.previewOn) parts.push(p);
    }
    if (this.previewOn) parts.push({ seat: mine, orders: this.draftPart() });
    return parts;
  }

  touch() {
    this.dirty = true;
    this.livePlayer.changed?.(); // the streaming player renders ahead: tell it (the live sequencer reads the orders as it plays)
    if (this.ready) {
      this.ready = false;
      this.enqueue(() => api.setReady(this.sid, this.token, false)).catch(() => {});
      this.updateCommit();
    }
    this.scheduleSave(800);
  }

  scheduleSave(ms) {
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => this.enqueue(() => this.saveNow()).catch(() => {}), ms);
  }

  /** PUT current orders. Returns true if accepted. */
  async saveNow() {
    if (!this.canEdit()) return false; // stays dirty; flushed when the next round opens
    try {
      const r = await api.putOrders(this.sid, this.token, this.orders);
      if (r.ok) {
        this.errors = [];
        this.dirty = false;
        if (r.sounds && this.st.you) {
          this.st.you.sounds = r.sounds;
          this.updateTop();
        }
      } else {
        this.errors = r.errors;
      }
      this.updateErrors();
      return !!r.ok;
    } catch (e) {
      if (e.status !== 409) this.errors = [{ path: '', message: e.message }];
      this.updateErrors();
      return false;
    }
  }

  async commit() {
    try {
      if (this.ready) {
        this.ready = false;
        this.updateCommit();
        await this.enqueue(() => api.setReady(this.sid, this.token, false));
        return;
      }
      clearTimeout(this.saveT);
      const ok = await this.enqueue(() => this.saveNow());
      if (!ok) return;
      await this.enqueue(() => api.setReady(this.sid, this.token, true));
      this.ready = true;
      this.updateCommit();
    } catch (e) {
      this.errors = [{ path: '', message: e.message }];
      this.updateErrors();
    }
  }

  // ------------------------------------------------------------ rendering

  render() {
    const phase = this.st.phase;
    const want = phase === 'lobby' ? 'lobby' : phase === 'ended' ? 'end' : 'game';
    if (want !== this.view) {
      this.view = want;
      clear(this.root);
      this.refs = {};
      if (want === 'lobby') this.buildLobby();
      else if (want === 'end') this.buildEnd();
      else this.buildGame();
    }
    this.updateTop();
    this.updateMix();
    this.updateCommit();
    this.updateLobby();
    this.updateEnd();
    this.updateRoundDialog();
    this.updateErrors();
  }

  inviteLink() {
    return `${location.origin}${location.pathname}#/s/${this.sid}`;
  }

  buildLobby() {
    const r = this.refs;
    r.seats = h('strong');
    r.startBtn = this.host
      ? h('button.primary', { onclick: async (e) => {
          e.target.disabled = true;
          await unlock();
          try { await api.start(this.sid, this.host); } catch (err) { alert(err.message); e.target.disabled = false; }
        } }, 'Start session')
      : h('p.muted', 'Waiting for the host to start…');
    r.players = h('ul.player-list');
    this.root.append(h('div.card.lobby',
      h('h2', 'Lobby'),
      h('p.lobby-you', 'You are ', this.nameChip()),
      h('p', 'Players: ', r.seats),
      r.players,
      h('p.muted', 'Share this link so others can join:'),
      h('div.invite', h('input', { readonly: true, value: this.inviteLink(), onfocus: (e) => e.target.select() }),
        h('button', { onclick: () => navigator.clipboard?.writeText(this.inviteLink()) }, 'Copy')),
      r.startBtn));
  }

  updateLobby() {
    if (this.view !== 'lobby') return;
    this.refs.seats.textContent = String(this.st.seat_count);
    this.fillPlayers(this.refs.players, false);
  }

  /** A round has been played: the dialog with the song so far (and at the end of the game, its downloads). */
  showRoundDialog(n) {
    if (this.freeform) return;
    this.songDlg ??= new SongDialog({
      sid: this.sid, token: this.token, state: () => this.st, stamp: () => fileStamp(),
      onListen: () => { if (this.playing) this.togglePlay(); }, // not both at once
      voteResult: () => this.voteResult ?? null,
      onClose: () => { this.songDlg = null; }, // the Vote button (the commit button during a vote) reopens it
    });
    this.songDlg.show(n);
  }

  updateRoundDialog() {
    this.songDlg?.update();
  }

  closeRoundDialog() {
    this.songDlg?.close();
  }

  /** The header's list of sounds played in earlier rounds (rebuilt only when it changes, so a held preview keeps going). */
  fillSoundList() {
    const r = this.refs;
    const list = this.st.you?.sound_list;
    if (!r.soundList || list === this.soundListShown) return;
    this.soundListShown = list;
    clear(r.soundList);
    if (!list?.length) {
      r.soundList.append(h('p.muted', 'None yet: the sounds of your earlier rounds show up here.'));
      return;
    }
    for (const { instrument: inst, slots, track } of list) {
      const name = inst.name || `Track ${track}`;
      r.soundList.append(h('div.sound-row',
        holdButton(() => this.panel.aud.hold(inst, this.panel.audition.note, this.panel.audition.vel),
          { title: `Preview ${name}: sounds the audition note while you hold it`, 'aria-label': `Preview ${name}` }),
        h('span.sound-name', name),
        h('span.muted.sound-rounds', `round${slots.length > 1 ? 's' : ''} ${slots.join(', ')}`),
        h('button.small', { type: 'button', title: `Load ${name} into the selected track (its notes and effects stay)`,
          onclick: () => this.panel.replaceActive(structuredClone(inst), inst.name) }, 'Load')));
    }
  }

  /** A new player list: notice when the host has removed this player, or let them play in this round already. */
  applyPlayers(players) {
    this.st.players = players;
    const me = this.st.you && players.find((p) => p.seat === this.st.you.seat_index);
    if (this.st.you && !me) return this.removed();
    if (me && me.eligible !== this.st.you.eligible) this.refresh().catch(() => {}); // admitted: the round is ours to edit now
    this.updateTop();
    this.updateLobby();
  }

  /** The host has removed this player: stop everything and say so. */
  removed() {
    this.destroy();
    this.onKicked?.();
    this.view = 'removed';
    clear(this.root).append(h('div.card',
      h('h2', 'Removed from the session'),
      h('p', 'The host has removed you from this session. You can take a new seat with the session link.'),
      h('button', { onclick: () => this.onLeave() }, 'Back to start')));
  }

  /** The host's buttons for player `p`'s row: "Join now" for one waiting for the next round, and "Kick". */
  hostActions(p, state) {
    if (!this.host || p.seat === this.st.you?.seat_index) return null;
    const act = async (e, fn) => {
      e.currentTarget.disabled = true;
      try { await fn(); } catch (err) { alert(err.message); }
    };
    const join = state === 'next' && this.st.round?.state === 'open'
      ? h('button.small', { type: 'button', title: `Let ${p.name} play in this round instead of waiting for the next one`,
          onclick: (e) => act(e, () => api.admit(this.sid, this.host, p.seat)) }, 'Join now')
      : null;
    const kick = h('button.small.kick', { type: 'button', title: `Remove ${p.name} from the session`, onclick: (e) => {
      if (p.online !== false && !confirm(`Kick ${p.name}? They are still connected. Their part for this round is dropped and they leave the session.`)) return;
      act(e, () => api.kick(this.sid, this.host, p.seat));
    } }, 'Kick');
    return h('span.player-actions', join, kick);
  }

  /**
   * List the players in `ul`, this one marked "(you)", and those whose page has gone away marked disconnected; with
   * `round`, each one's state in the current round: ready, still writing, or joining next round.
   */
  fillPlayers(ul, round) {
    const mine = this.st.you?.seat_index;
    clear(ul);
    for (const p of this.st.players ?? []) {
      const state = !round ? '' : !p.eligible ? 'next' : p.ready ? 'ready' : 'waiting';
      const mark = { ready: '✓', waiting: '…', next: '→', '': '' }[state];
      const note = { ready: 'ready', waiting: 'writing', next: 'joins next round', '': '' }[state];
      const li = h(`li${state ? `.${state}` : ''}`,
        mark ? h('span.mark', { 'aria-hidden': 'true' }, mark) : null,
        h('span.who', p.name, p.seat === mine ? h('span.muted', ' (you)') : null),
        p.online === false ? h('span.offline-tag', { title: 'Their page is closed or has lost its connection' }, 'disconnected') : null,
        note ? h('span.note', note) : null,
        this.hostActions(p, state));
      li.classList.toggle('offline', p.online === false);
      ul.append(li);
    }
  }

  /**
   * This player's nickname as a button: click it to type a new one (Enter or leaving the field saves it, Escape keeps the
   * old one). Saved on the server and in this browser, for the next session.
   */
  nameChip() {
    const label = h('span.name-text');
    const btn = h('button.name-chip', { type: 'button', title: 'Your nickname: click to change it' }, icon('user'), label);
    const show = () => { label.textContent = this.st.you?.name ?? ''; };
    this.nameChips = [...(this.nameChips ?? []).filter((c) => c.btn.isConnected), { btn, show }];
    show();
    btn.addEventListener('click', () => {
      const input = h('input.name-edit', { type: 'text', value: this.st.you?.name ?? '', maxlength: MAX_NICK, 'aria-label': 'Your nickname' });
      let done = false;
      const finish = async (save) => {
        if (done) return;
        done = true;
        const name = tidyNick(input.value);
        input.replaceWith(btn);
        if (!save || !name || name === this.st.you?.name) return;
        try {
          const r = await api.setName(this.sid, this.token, name);
          this.st.you.name = r.name;
          saveNick(r.name);
          for (const c of this.nameChips) c.show();
        } catch (err) {
          alert(`The nickname was not changed: ${err.message}`);
        }
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        e.stopPropagation(); // typing a name is not playing notes
      });
      input.addEventListener('blur', () => finish(true));
      btn.replaceWith(input);
      input.focus();
      input.select();
    });
    return btn;
  }

  buildGame() {
    const tracks = Math.min(this.st.config.max_lanes, this.st.config.max_instruments);
    // Every player always has the full set of tracks; with unlimited tracks that is "at least the starting number".
    ensureTracks(this.orders, this.unlimited ? Math.max(tracks, this.orders.lanes.length) : tracks, this.presets);
    const r = this.refs;
    const cfg = this.st.config;
    const totalRows = cfg.bars * cfg.rows_per_bar;
    const free = this.freeform;
    if (!free) { // the round machinery of a game; a freeform session has none of it
      r.round = h('span'); r.timer = h('span'); r.seats = h('span');
      // "ready 2 / 3", and on hover (or focus) who is ready and who is still writing.
      r.readyText = h('span');
      r.readyList = h('ul.player-list');
      r.offline = h('span.offline-count', { hidden: true });
      r.ready = h('span.ready-count', { tabindex: 0 }, r.readyText, r.offline,
        h('div.players-pop', { role: 'tooltip' }, h('div.players-pop-title', 'Players'), r.readyList));
      r.nameChip = this.nameChip();
      // "sounds 3 / 8", and on hover (or focus) the sounds played in earlier rounds, each one loadable into the
      // selected track: the same sound again, so it costs nothing more.
      r.soundsText = h('span');
      r.soundList = h('div.sound-list');
      r.sounds = h('span.sounds-count', { tabindex: 0 }, r.soundsText,
        h('div.players-pop.sounds-pop',
          h('div.players-pop-title', 'Your sounds'),
          h('p.muted.sounds-help', 'Different sounds you have played, of the most each player may use. Reusing one is free; effects cost nothing. Load one into the selected track:'),
          r.soundList));
      r.endBtn = this.host
        ? h('button.small', { onclick: async (e) => {
            if (!confirm('End the session after the current round resolves?')) return;
            try { await api.end(this.sid, this.host); this.st.end_requested = true; this.updateTop(); } catch (err) { alert(err.message); }
          } }, 'End after this round')
        : null;
      // Ready / Unready while writing; during a vote on the round just played, it opens the vote (the round's dialog).
      r.commit = h('button.primary', { onclick: () => {
        const rd = this.st.round;
        if (rd?.vote) this.showRoundDialog(rd.n);
        else this.commit();
      } }, 'Ready');
      r.commitInfo = h('span.muted.commit-info');
    }
    r.errors = h('ul.errors');
    r.help = helpButton({
      title: free ? 'Freeform' : 'How this works',
      body: free ? [
        'A workspace for one person: write patterns and effects with as many tracks as you like. There are no rounds and nothing to commit.',
        h('ul', h('li', 'Each row of the track roll is one instrument. Click a track to shape its sound in the panel above, and place notes in its cells.'),
          h('li', 'Drag across the bar numbers to loop a section while you work.'),
          h('li', 'The footer plays everything you have written; your work is kept while the session is open.'),
          h('li', 'The download menu in the header saves the song as audio (rendered on the server or in this browser), or all your patches, notes and effects as one scene file.')),
      ] : [
        'Every round, each player writes a short looping part. When everyone has committed, the parts are mixed into one band loop that plays under the next round.',
        h('ul', h('li', 'Each row of the track roll is one instrument. Click a track to shape its sound in the panel above, and place notes in its cells.'),
          h('li', 'Drag across the bar numbers to loop a section while you work.'),
          h('li', 'The footer plays your draft over the last round\'s band, your draft alone, or the last round as it was played.'),
          h('li', 'Ready sends your part (Unready takes it back to keep editing). The round ends when everyone is ready.'),
          h('li', 'Then everyone hears the song so far and votes, in secret, on keeping the round. It takes everyone\'s yes: otherwise the round is played again, up to the attempts the game allows (the last attempt is kept as it is).'),
          h('li', 'The download menu in the header saves the song so far or your own part as audio, or your patches, notes and effects as one scene file.')),
      ],
    });
    // Fullscreen toggle (hidden where the browser has no fullscreen API, e.g. iPhones).
    r.fsBtn = h('button.icon-btn', { type: 'button', onclick: () => {
      if (document.fullscreenElement) document.exitFullscreen?.();
      else document.documentElement.requestFullscreen?.().catch(() => {});
    } });
    r.fsBtn.hidden = !document.fullscreenEnabled;
    this.onFullscreen = () => this.updateFullscreenBtn();
    document.addEventListener('fullscreenchange', this.onFullscreen);
    this.updateFullscreenBtn();
    r.exportBtn = menuButton(h('button.icon-btn', { type: 'button', title: 'Download: the song as audio, or everything as a scene file', 'aria-label': 'Download' }, icon('download')),
      () => this.downloadItems(), 'Download');
    r.top = free
      ? h('header.topbar', r.fsBtn, h('strong.mode-name', 'Freeform'), this.bpmField(), h('span.spacer'), r.exportBtn, r.help)
      : h('header.topbar', r.fsBtn, r.round, r.timer, r.ready, r.seats, r.sounds, h('span.spacer'), r.nameChip, r.endBtn, r.commitInfo, r.commit, r.exportBtn, r.help);

    r.playBtn = h('button.primary', { onclick: () => this.togglePlay() }, '▶ Play');
    // What a game plays (once there is a band, the last round kept): the band with your draft in place of your own part,
    // your draft alone, or the last round as it was played. Freeform has nothing but your own part.
    if (free) this.previewOn = true;
    else {
      const mode = (key, label, title) => h('button', { type: 'button', 'data-mode': key, title, onclick: () => this.setListen(key) }, label);
      r.listen = h('div.listen-mode', { role: 'group', 'aria-label': 'What to play' },
        mode('both', 'Band + my part', 'The last round\'s band, with your draft in place of your part'),
        mode('mine', 'My part only', 'Just your draft'),
        mode('band', 'Last round', 'The last round as it was played, your old part included'));
    }
    this.spectrum?.destroy();
    this.spectrum = new Spectrum();
    const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
    r.foot = h('footer.bottombar', r.playBtn, r.listen,
      h('span.footer-links', link('https://github.com/Dentosal/composing-coordination', 'source code'),
        link('https://github.com/Dentosal/composing-coordination/issues/new', 'report a bug')),
      this.spectrum.el);

    const instRoot = h('div');
    const patRoot = h('div');
    this.pattern = new PatternEditor(patRoot, {
      totalRows, rowsPerBar: cfg.rows_per_bar, maxLanes: cfg.max_lanes,
      getOrders: () => this.orders, onChange: () => this.touch(), onSpace: () => this.togglePlay(),
      onSelect: () => this.panel.render(), // the active column picks the patch shown in the instrument panel
      onVolume: () => this.panel.render(),
      // Typing a note sounds the active track's patch (the panel owns the shared auditioner).
      onAudition: (lane, note, vel) => {
        const inst = this.orders.instruments.find((i) => i.id === this.orders.lanes[lane]?.instrument);
        if (inst && this.isAudible(inst.id)) this.panel.aud.once(inst, note, vel);
      },
      onPlay: (kind, a, b) => this.playPattern(kind, a, b),
      isMuted: (id) => this.muted.has(id),
      isSolo: (id) => this.solo.has(id),
      isAudible: (id) => this.isAudible(id),
      onToggleMute: (id) => this.toggleMute(id),
      onToggleSolo: (id) => this.toggleSolo(id),
      onAddTrack: this.unlimited ? () => this.addTrack() : null,
      // Freeform: the buttons at the right end of the roll make the song one bar longer or shorter.
      onBars: this.freeform ? (delta) => this.setBars(this.st.config.bars + delta) : null,
      // ...and the copy buttons beside them extend it with a repeat of its last 1 or 4 bars.
      onCopyBars: this.freeform ? (n) => this.copyLastBars(n) : null,
      getBars: () => this.st.config.bars,
      canAddTrack: () => this.orders.lanes.length < MAX_UNLIMITED_TRACKS,
      getLoop: () => this.loop,
      onLoop: (loop, final) => this.setLoop(loop, final),
    });
    this.panel = new InstrumentPanel(instRoot, {
      presets: this.presets, bpm: cfg.bpm, seed: cfg.seed, getActive: () => this.pattern.cur.lane,
      getOrders: () => this.orders, onChange: () => { this.touch(); this.pattern.syncHeads(); },
      onRename: () => this.pattern.syncHeads(),
      onMode: () => this.pattern.render(), // piano roll on/off changes how the roll draws the track
      onFxChange: () => this.pattern.render(), // the instrument change dropped effect-cell entries for nodes it no longer has
      onDeleteTrack: this.unlimited ? (lane) => this.deleteTrack(lane) : null,
      canDeleteTrack: () => this.orders.lanes.length > 1,
    });

    this.root.append(r.top, r.errors,
      h('div.workspace',
        h('aside.panel', instRoot),
        h('section.panel.pattern', patRoot)),
      r.foot);
    this.applyMixMute();
    this.updateMix();
  }

  updateFullscreenBtn() {
    const b = this.refs.fsBtn;
    if (!b) return;
    const on = !!document.fullscreenElement;
    const label = on ? 'Exit fullscreen' : 'Fullscreen';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.replaceChildren(icon(on ? 'collapse' : 'expand'));
  }

  updateTop() {
    const r = this.refs;
    if (this.view !== 'game' || !r.round) return;
    const st = this.st;
    const rd = st.round;
    r.round.textContent = `Round ${rd?.slot ?? '–'}${st.config.rounds ? ` / ${st.config.rounds}` : ''}`
      + (rd && rd.attempts > 1 ? ` · attempt ${rd.attempt} / ${rd.attempts}` : '');
    r.readyText.textContent = `ready ${st.ready_count} / ${st.eligible_count}`;
    const snd = st.you?.sounds;
    r.sounds.hidden = !snd;
    if (snd) {
      r.soundsText.textContent = `sounds ${snd.used} / ${snd.budget}`;
      r.sounds.classList.toggle('over', snd.used > snd.budget);
    }
    this.fillSoundList();
    const gone = (st.players ?? []).filter((p) => p.online === false).length;
    r.offline.textContent = gone ? `${gone} disconnected` : '';
    r.offline.hidden = !gone;
    this.fillPlayers(r.readyList, true);
    const waiting = st.seat_count - st.eligible_count; // seated, but their first round is the next one
    r.seats.textContent = waiting > 0 ? `${waiting} joining next round` : '';
    r.seats.hidden = waiting <= 0;
    if (st.end_requested) r.round.textContent += ' (last)';
    this.tick();
  }

  tick() {
    const r = this.refs;
    if (this.view !== 'game' || !r.timer) return;
    const d = this.st.round?.deadline;
    const vote = this.st.round?.vote;
    if (vote) { r.timer.textContent = `voting (${vote.cast} / ${vote.total})`; return; }
    if (!d) r.timer.textContent = this.st.round?.state === 'rendering' ? 'rendering…' : 'no timer';
    else {
      const left = d - Date.now();
      r.timer.textContent = left > 0 ? `⏱ ${fmtTime(left)}` : this.st.config.timeout_policy === 'Wait' ? 'overdue, waiting' : 'time up';
    }
    if (this.st.round?.state === 'rendering') r.timer.textContent = 'rendering…';
  }

  updateMix() {
    const r = this.refs;
    if (this.view !== 'game' || !r.foot) return;
    const hasAudio = (!!this.mixRound && this.playMix) || (this.previewOn && !!this.previewPlayer.buffer);
    r.playBtn.disabled = !hasAudio;
    r.playBtn.textContent = this.playing ? '■ Stop' : '▶ Play';
    if (r.listen) {
      r.listen.hidden = !this.mixRound; // nothing to choose before there is a band
      for (const b of r.listen.children) b.classList.toggle('active', b.dataset.mode === this.listenMode());
    }
  }

  /** Which of the footer's three listening modes the band and preview switches make. */
  listenMode() {
    if (!this.previewOn) return 'band';
    return this.playMix ? 'both' : 'mine';
  }

  /** Switch to a listening mode: 'both' (the band with your draft), 'mine' (your draft) or 'band' (the last round as played). */
  setListen(mode) {
    const band = mode !== 'mine';
    const mine = mode !== 'band';
    // Switch on before switching off, so the stream never has nothing to play in between (which would stop it).
    if (band && !this.playMix) this.setPlayMix(true);
    if (mine && !this.previewOn) this.togglePreview();
    if (!band && this.playMix) this.setPlayMix(false);
    if (!mine && this.previewOn) this.togglePreview();
    this.updateMix();
  }

  /**
   * Save the whole draft as one file: every patch (with its piano-roll setting), all notes and all effects, exactly as
   * the orders format holds them, plus the loop's tempo and size for context.
   */
  async exportAll() {
    // Copy the scene as it is now: the version lookup can take a moment, and edits made meanwhile must not slip in.
    const cfg = { ...this.st.config };
    const orders = structuredClone(this.orders);
    const file = sceneFile(cfg, orders, await api.version());
    downloadText(`band-game-tracks-${fileStamp()}.json`, JSON.stringify(file, null, 1) + '\n');
  }

  /** The header's download menu: audio files of the song (freeform: rendered on the server or in this browser; a game:
   *  the rounds so far, or your own draft), and the scene file. The audio has every track, whatever is muted or soloed. */
  downloadItems() {
    const seat = this.st.you?.seat_index ?? 0;
    const save = (name, wav) => downloadBlob(`${name}-${fileStamp()}.wav`, new Blob([wav], { type: 'audio/wav' }));
    const scene = { label: 'Scene file', detail: 'All patches, notes and effects (.json), to open again from the start page', run: () => this.exportAll() };
    if (this.freeform) {
      return [
        { label: 'Song, rendered on the server', detail: 'Audio (.wav), made by the server',
          run: async (progress) => { progress('Rendering on the server…'); save('song-server', await api.fetchRender(this.sid, this.token, this.orders)); } },
        { label: 'Song, rendered in this browser', detail: 'Audio (.wav): the same file, made on this computer',
          run: async (progress) => {
            progress('Rendering… 0%');
            save('song-browser', await renderSong(this.st.config, seat, this.orders, (f) => progress(`Rendering… ${Math.round(f * 100)}%`)));
          } },
        'sep', scene,
      ];
    }
    return [
      { label: 'Song so far', detail: 'Audio (.wav): every round played so far, back to back',
        disabled: this.st.latest_mix == null && 'Audio (.wav): available once the first round has been played',
        run: async (progress) => { progress('Rendering on the server…'); save('song-so-far', await api.fetchSongSoFar(this.sid, this.token)); } },
      { label: 'My part', detail: 'Audio (.wav): your current draft on its own',
        run: async (progress) => { progress('Rendering on the server…'); save('my-part', await api.fetchRender(this.sid, this.token, this.orders)); } },
      'sep', scene,
    ];
  }

  /** Freeform: ask for a different length (asking before it drops anything), then apply it. */
  async setBars(value) {
    const cfg = this.st.config;
    const bars = Math.round(Number(value));
    if (!this.freeform || !Number.isFinite(bars) || bars < 1 || bars > MAX_FREEFORM_BARS || bars === cfg.bars) return;
    const total = bars * cfg.rows_per_bar;
    const loses = this.orders.lanes.some((l) => l.steps.some((s) => s.row >= total) || (l.fx ?? []).some((f) => f.row >= total));
    if (loses && !confirm(`Shorten the song to ${bars} bar${bars === 1 ? '' : 's'}? The notes and effects after the end are deleted.`)) return false;
    try {
      await this.enqueue(() => this.saveNow()); // the server drops what is past the end from its copy; make sure it has the latest
      await api.setBars(this.sid, this.token, bars);
    } catch (e) {
      alert(e.message);
      return false;
    }
    this.applyBars(bars);
    return true;
  }

  /** Freeform: make the song `n` bars longer, the new bars a copy of the last `n` (notes and effects of every track). */
  async copyLastBars(n) {
    const cfg = this.st.config;
    const old = cfg.bars;
    if (!this.freeform || n < 1 || n > old || old + n > MAX_FREEFORM_BARS) return;
    if (!(await this.setBars(old + n))) return;
    const span = n * cfg.rows_per_bar;
    const from = (old - n) * cfg.rows_per_bar;
    const to = old * cfg.rows_per_bar;
    const inSrc = (x) => x.row >= from && x.row < to;
    for (const lane of this.orders.lanes) {
      lane.steps.push(...lane.steps.filter(inSrc).map((s) => ({ ...structuredClone(s), row: s.row + span })));
      const fx = (lane.fx ?? []).filter(inSrc).map((f) => ({ ...structuredClone(f), row: f.row + span }));
      if (fx.length) lane.fx.push(...fx);
    }
    this.pattern.render();
    this.touch();
  }

  /**
   * Freeform: the tempo box in the header. Typing or the arrows apply it after a short pause (so holding an arrow does
   * not restart playback at every step); Enter or leaving the box applies it at once. A value out of range is put back.
   */
  bpmField() {
    const input = h('input.bpm-input', { type: 'number', min: MIN_BPM, max: MAX_BPM, step: 'any', value: String(this.st.config.bpm),
      'aria-label': 'Tempo (BPM)', title: `Tempo in beats per minute, ${MIN_BPM} to ${MAX_BPM}` });
    let t = null;
    const apply = () => { clearTimeout(t); this.setBpm(input.value); };
    input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(apply, 500); });
    input.addEventListener('change', apply);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); apply(); input.blur(); }
      e.stopPropagation(); // typing digits is not playing notes
    });
    this.refs.bpm = input;
    return h('label.bpm-field', input, h('span.muted', 'BPM'));
  }

  async setBpm(value) {
    const bpm = Math.round(Number(value) * 100) / 100;
    if (!this.freeform || !(bpm >= MIN_BPM && bpm <= MAX_BPM)) {
      if (this.refs.bpm) this.refs.bpm.value = String(this.st.config.bpm);
      return;
    }
    if (bpm === this.st.config.bpm) return;
    try {
      await api.setBpm(this.sid, this.token, bpm);
    } catch (e) {
      alert(e.message);
      if (this.refs.bpm) this.refs.bpm.value = String(this.st.config.bpm);
      return;
    }
    this.applyBpm(bpm);
  }

  /** The tempo changed: the instrument panel's auditioner follows, and playback carries on from the same row at the new tempo. */
  applyBpm(bpm) {
    const cfg = this.st.config;
    if (bpm === cfg.bpm) return;
    const pos = this.playing ? this.previewPlayer.position() : null;
    const row = pos == null ? null : Math.floor(pos / (60 / (cfg.bpm * (cfg.rows_per_bar / 4)))) % (cfg.bars * cfg.rows_per_bar);
    cfg.bpm = bpm;
    this.panel?.aud.setBpm(bpm);
    if (this.refs.bpm && document.activeElement !== this.refs.bpm) this.refs.bpm.value = String(bpm);
    if (this.playing) this.playPattern('cursor', row ?? 0);
  }

  /** The song length changed: trim the draft, resize the roll and stop playback (it was cut to the old length). */
  applyBars(bars) {
    const cfg = this.st.config;
    if (bars === cfg.bars) return;
    const grew = bars > cfg.bars;
    cfg.bars = bars;
    const total = bars * cfg.rows_per_bar;
    for (const lane of this.orders.lanes) {
      lane.steps = lane.steps.filter((s) => s.row < total);
      if (lane.fx) {
        lane.fx = lane.fx.filter((f) => f.row < total);
        if (!lane.fx.length) delete lane.fx;
      }
    }
    if (this.loop && this.loop.from >= total) this.loop = null;
    else if (this.loop) this.loop = { from: this.loop.from, to: Math.min(this.loop.to, total - 1) };
    if (this.playing) {
      this.playing = false;
      this.mixPlayer?.stop();
      this.livePlayer.stop();
    }
    if (this.pattern) this.pattern.loop = this.loop; // the editor keeps its own copy of the loop
    this.pattern?.setTotalRows(total, grew);
    this.updateMix();
  }

  /** Sessions where players add and delete tracks themselves. */
  get unlimited() {
    return !!this.st?.config.unlimited_tracks || this.freeform;
  }

  /** Freeform mode: one person, no game (no rounds, no committing, nobody else). */
  get freeform() {
    return !!this.st?.config.freeform;
  }

  addTrack() {
    if (!this.unlimited || this.orders.lanes.length >= MAX_UNLIMITED_TRACKS) return;
    const { instrument, lane } = newTrack(this.orders, this.presets);
    this.orders.instruments.push(instrument);
    this.orders.lanes.push(lane);
    this.pattern.setDomain('note');
    this.pattern.anchor = null;
    this.pattern.cur = { lane: this.orders.lanes.length - 1, row: this.pattern.cur.row }; // the new track becomes the active one
    this.touch();
    this.pattern.render();
    this.panel.render();
  }

  /** Delete a track (its instrument, notes and effects). Never the last one. */
  deleteTrack(index) {
    const lane = this.orders.lanes[index];
    if (!this.unlimited || !lane || this.orders.lanes.length <= 1) return;
    const inst = this.orders.instruments.find((i) => i.id === lane.instrument);
    if (!confirm(`Delete track ${index + 1} "${inst?.name || lane.instrument}"? Its patch, notes and effects are lost.`)) return;
    this.orders.lanes.splice(index, 1);
    this.orders.instruments = this.orders.instruments.filter((i) => i.id !== lane.instrument);
    this.muted.delete(lane.instrument);
    this.solo.delete(lane.instrument);
    this.pattern.setDomain('note');
    this.pattern.anchor = null;
    this.pattern.cur = { lane: Math.min(index, this.orders.lanes.length - 1), row: this.pattern.cur.row };
    this.touch();
    this.pattern.render();
    this.panel.render();
    this.applyMixMute();
    this.updateMix();
  }

  /** With a track soloed only that track is heard, otherwise everything not muted. */
  isAudible(id) {
    return this.solo.size ? this.solo.has(id) : !this.muted.has(id);
  }

  /** Solo is exclusive (at most one track) and soloing a muted track unmutes it. */
  toggleSolo(id) {
    if (this.solo.has(id)) this.solo.clear();
    else {
      this.solo.clear();
      this.solo.add(id);
      this.muted.delete(id);
    }
    this.applyListening();
  }

  /** Muting the soloed track ends its solo, so a track is never both. */
  toggleMute(id) {
    if (!this.muted.delete(id)) {
      this.muted.add(id);
      this.solo.delete(id);
    }
    this.applyListening();
  }

  /** The band is silenced while a track is soloed or when "Previous round" is off. Only affects local playback. */
  applyMixMute() {
    if (this.stream) this.livePlayer.changed(); // the band is part of what the stream plays (see streamParts)
    else this.mixPlayer.setMuted(this.solo.size > 0 || !this.playMix);
  }

  setPlayMix(on) {
    this.playMix = on;
    try { localStorage.setItem('playPrevRound', on ? '1' : '0'); } catch {}
    this.applyMixMute();
    this.stopIfSilent();
    this.updateMix();
  }

  /** Streaming: when the band and the preview are both off, there is nothing left to hear, so stop. */
  stopIfSilent() {
    if (this.stream && this.playing && !this.streamParts().length) {
      this.playing = false;
      this.livePlayer.stop();
    }
  }

  applyListening() {
    this.pattern.render();
    this.livePlayer.changed?.();
    // Solo means "hear only this": silence the band mix (it can't be split per track) and make sure the draft preview is on.
    this.applyMixMute();
    if (this.solo.size && !this.previewOn) this.togglePreview();
    this.updateMix();
  }

  /** True when there is nothing to play yet: no band mix (round 1) and no rendered preview. */
  needsPreview() {
    return !(this.mixRound && this.playMix) && !(this.previewOn && this.previewPlayer.buffer);
  }

  /** Nothing to hear yet: turn the preview on and start `what` as soon as it has rendered. */
  playWhenPreviewReady(what) {
    this.pendingPlay = what;
    if (!this.previewOn) this.togglePreview();
    else this.updateMix();
  }

  /** Playback region for the current loop, starting at `fromRow` if that is inside it (else at the loop's start). No loop: undefined, or the whole song from `fromRow`. */
  transportRegion(fromRow) {
    const cfg = this.st.config;
    const rowSecs = 60 / (cfg.bpm * (cfg.rows_per_bar / 4));
    const lp = this.loop;
    if (!lp) return fromRow ? { offset: fromRow * rowSecs, loopStart: 0, loopEnd: cfg.bars * cfg.rows_per_bar * rowSecs } : undefined;
    const inside = fromRow != null && fromRow >= lp.from && fromRow <= lp.to;
    return { offset: (inside ? fromRow : lp.from) * rowSecs, loopStart: lp.from * rowSecs, loopEnd: (lp.to + 1) * rowSecs };
  }

  /** The loop was set, moved or cleared. When it is released while playing, carry on inside it (or the whole song). */
  setLoop(loop, final) {
    this.loop = loop;
    if (!final || !this.playing) return;
    const pos = this.mixPlayer?.position() ?? this.previewPlayer.position();
    const cfg = this.st.config;
    const rowSecs = 60 / (cfg.bpm * (cfg.rows_per_bar / 4));
    this.playPattern('cursor', pos == null ? 0 : Math.floor(pos / rowSecs) % (cfg.bars * cfg.rows_per_bar));
  }

  /** Start or stop the whole transport: the band mix and, if on, the preview, started on the same tick. */
  async togglePlay() {
    if (!this.playing && this.needsPreview()) return this.playWhenPreviewReady({ kind: 'full' });
    if (this.playing) {
      this.playing = false;
      this.mixPlayer?.stop();
      this.previewPlayer.stop();
    } else {
      const c = await unlock();
      const when = c.currentTime + 0.05;
      this.playing = true;
      const region = this.transportRegion();
      // Streaming, the one player plays the band too, so it always starts.
      await Promise.all([this.mixPlayer?.play(when, region), this.previewOn || this.stream ? this.previewPlayer.play(when, region) : null]);
      if (!this.mixPlayer?.playing && !this.previewPlayer.playing) this.playing = false;
    }
    this.updateMix();
  }

  /**
   * Play from a pattern position: 'cursor' starts at row `a` and loops the loop region (or the whole mix when there is
   * none); 'region' loops rows a..b.
   * Restarts if already playing. The preview, if on, follows the same region.
   */
  async playPattern(kind, a, b) {
    if (this.needsPreview()) return this.playWhenPreviewReady({ kind, a, b });
    const rowSecs = 60 / (this.st.config.bpm * (this.st.config.rows_per_bar / 4));
    const region = kind === 'cursor'
      ? this.transportRegion(a) ?? { offset: 0, loopStart: 0, loopEnd: this.st.config.bars * this.st.config.rows_per_bar * rowSecs }
      : { offset: a * rowSecs, loopStart: a * rowSecs, loopEnd: (b + 1) * rowSecs };
    if (this.playing) {
      this.mixPlayer?.stop();
      this.previewPlayer.stop();
    }
    const c = await unlock();
    const when = c.currentTime + 0.05;
    this.playing = true;
    await Promise.all([this.mixPlayer?.play(when, region), this.previewOn || this.stream ? this.previewPlayer.play(when, region) : null]);
    if (!this.mixPlayer?.playing && !this.previewPlayer.playing) this.playing = false;
    this.updateMix();
  }

  togglePreview() {
    this.previewOn = !this.previewOn;
    if (!this.previewOn) this.pendingPlay = null;
    if (this.stream) {
      // One stream plays the band and the draft: only what it plays changes.
      this.livePlayer.changed();
      this.stopIfSilent();
    } else if (!this.previewOn) {
      this.previewPlayer.stop();
      if (!this.mixPlayer?.playing) this.playing = false;
    }
    if (this.previewOn) this.previewReady();
    this.updateMix();
  }

  get previewPlayer() {
    return this.livePlayer;
  }

  /** The preview needs no render: start it (or the play command that was waiting for it). */
  async previewReady() {
    const pending = this.pendingPlay;
    this.pendingPlay = null;
    if (pending?.kind === 'full') await this.togglePlay();
    else if (pending) await this.playPattern(pending.kind, pending.a, pending.b);
    else await this.startPreviewInSync();
    this.updateMix();
  }

  /** If the transport is running but the preview is not yet (first render finished late), join on the mix's next loop boundary. */
  async startPreviewInSync() {
    if (!this.playing || this.previewPlayer.playing || !this.previewPlayer.buffer) return;
    const reg = this.mixPlayer?.playing ? this.mixPlayer.loopRegion() : undefined;
    let when = this.mixPlayer?.playing ? this.mixPlayer.nextBoundary() : undefined;
    let region = reg;
    const pos = reg && this.previewPlayer === this.livePlayer ? this.mixPlayer?.position() : null;
    if (pos != null) { // live: join at the next row of the running mix instead of waiting for the loop boundary
      const rowSecs = 60 / (this.st.config.bpm * (this.st.config.rows_per_bar / 4));
      let next = Math.ceil(pos / rowSecs - 1e-6) * rowSecs;
      when = getCtx().currentTime + 0.02 + (next - pos);
      if (next >= reg.loopEnd - 1e-6) next = reg.loopStart;
      region = { ...reg, offset: next };
    }
    await this.previewPlayer.play(when, region);
  }

  updatePlayhead() {
    if (this.view !== 'game' || !this.pattern) return;
    const pos = this.mixPlayer?.position() ?? this.previewPlayer.position();
    if (pos == null) return this.pattern.setPlayhead(null);
    const cfg = this.st.config;
    const rowSecs = 60 / (cfg.bpm * (cfg.rows_per_bar / 4));
    this.pattern.setPlayhead(Math.floor(pos / rowSecs) % (cfg.bars * cfg.rows_per_bar));
  }

  updateCommit() {
    const r = this.refs;
    if (this.view !== 'game' || !r.commit) return;
    const rs = this.st.round?.state;
    const eligible = this.st.you?.eligible;
    const vote = this.st.round?.vote;
    r.commit.disabled = false;
    r.commit.classList.toggle('ready', this.ready && !vote);
    r.commit.title = '';
    if (vote) { // anyone can listen; the round's players vote
      r.commit.textContent = `Vote (${vote.cast} / ${vote.total})`;
      r.commit.title = 'Listen to the song so far and vote on keeping this round';
      r.commitInfo.textContent = '';
    } else if (!eligible) {
      r.commit.disabled = true;
      r.commit.textContent = 'You join next round';
      r.commitInfo.textContent = 'You can keep editing; your part starts in the next round.';
    } else if (rs !== 'open') {
      r.commit.disabled = true;
      r.commit.textContent = 'Rendering mix…';
      r.commitInfo.textContent = '';
    } else if (this.ready) {
      r.commit.textContent = 'Unready';
      r.commit.title = 'You are ready. Click to keep editing';
      r.commitInfo.textContent = 'Waiting for the others.';
    } else {
      r.commit.textContent = 'Ready';
      r.commit.title = 'Save your part and say you are done with this round';
      r.commitInfo.textContent = '';
    }
  }

  updateErrors() {
    const r = this.refs;
    if (this.view !== 'game' || !r.errors) return;
    clear(r.errors).append(...this.errors.map((e) => h('li', e.path ? h('code', e.path, ': ') : null, e.message)));
  }

  buildEnd() {
    const r = this.refs;
    r.endBody = h('div');
    this.root.append(h('div.card.end', h('h2', 'Session ended'), r.endBody,
      h('button', { onclick: () => this.onLeave() }, 'Back to start')));
  }

  updateEnd() {
    if (this.view !== 'end') return;
    const body = clear(this.refs.endBody);
    if (!this.st.round && !this.st.latest_mix) {
      body.append(h('p.muted', 'The session ended before any round was played.'));
    } else if (this.st.song_ready) {
      body.append(
        h('p', 'The full song, all rounds back to back:'),
        h('audio', { controls: true, src: api.songUrl(this.sid, this.token) }),
        h('p.end-downloads', h('a.button', { href: api.songUrl(this.sid, this.token, true), download: 'song.wav' }, 'Download song.wav'),
          h('button', { type: 'button', title: 'Every player\'s tracks over the whole game, to open in the freeform editor', onclick: async (e) => {
            e.currentTarget.disabled = true;
            const b = e.currentTarget;
            try { await downloadGameScene(this.sid, this.token, this.st.config, fileStamp()); } catch (err) { alert(err.message); }
            b.disabled = false;
          } }, 'Download scene file')));
    } else {
      body.append(h('p.muted', 'Rendering the full song…'));
    }
  }
}
