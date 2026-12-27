/**
 * Class Alarm - Web Audio API Alarm Synthesizer
 * Generates 4 distinct looping alarm sounds offline with volume control.
 * No external MP3 files required.
 */

class AlarmAudio {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.loopTimer = null;
    this.isPlaying = false;
    this.volume = 0.8;
    this.unlocked = false;
    this.customEl = null;   // <audio> element for a user-chosen sound file
    this.customTimer = null;
  }

  /**
   * Initialize or resume the AudioContext inside a user gesture handler.
   */
  unlock() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }

    // Play a near-silent tick to satisfy strict mobile Safari/Chrome autoplay policies
    try {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      g.gain.value = 0.0001;
      osc.connect(g);
      g.connect(this.ctx.destination);
      osc.start();
      osc.stop(this.ctx.currentTime + 0.03);
    } catch (_) {
      // Ignore if not supported
    }

    this.unlocked = true;
    return true;
  }

  /**
   * Set master alarm volume (0.0 to 1.0).
   */
  setVolume(val) {
    this.volume = Math.max(0, Math.min(1, Number(val)));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.04);
    }
    if (this.customEl) this.customEl.volume = this.volume;
  }

  /**
   * Use a user-chosen audio file (object URL) as the "custom" alarm sound. Pass '' to clear it.
   */
  setCustom(url) {
    window.clearTimeout(this.customTimer);
    if (this.customEl) { try { this.customEl.pause(); } catch (_) { /* ignore */ } this.customEl = null; }
    if (!url) return;
    const el = new Audio(url);
    el.loop = true;
    el.preload = 'auto';
    el.volume = this.volume;
    this.customEl = el;
  }

  hasCustom() { return !!this.customEl; }

  /**
   * Call inside a click handler: lets the browser later play the custom file without a click.
   */
  primeCustom() {
    const el = this.customEl;
    if (!el || this.isPlaying) return;
    el.muted = true;
    const p = el.play();
    const reset = () => { try { el.pause(); el.currentTime = 0; } catch (_) { /* ignore */ } el.muted = false; };
    if (p && p.then) p.then(reset).catch(() => { el.muted = false; }); else reset();
  }

  /**
   * Helper to schedule a single synthesized tone.
   */
  _playTone(freq, startOffset, duration, type = 'sine', peak = 0.45) {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime + startOffset;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(peak, now + 0.02);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(env);
    env.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + duration + 0.05);
  }

  /**
   * Play one cycle of the selected alarm sound pattern.
   * Returns the delay in ms until the next cycle.
   */
  _playPattern(soundId) {
    switch (soundId) {
      case 'bell':
        // Bright school-bell double shimmer
        this._playTone(1046.5, 0.0, 0.42, 'triangle', 0.5);
        this._playTone(1318.5, 0.16, 0.42, 'triangle', 0.48);
        this._playTone(1568.0, 0.32, 0.6, 'sine', 0.42);
        this._playTone(1046.5, 0.85, 0.42, 'triangle', 0.5);
        this._playTone(1318.5, 1.01, 0.42, 'triangle', 0.48);
        this._playTone(1568.0, 1.17, 0.65, 'sine', 0.42);
        return 2100;

      case 'digital':
        // Crisp classic digital alarm beeps
        this._playTone(880, 0.0, 0.11, 'square', 0.2);
        this._playTone(880, 0.16, 0.11, 'square', 0.2);
        this._playTone(880, 0.32, 0.11, 'square', 0.2);
        this._playTone(1174.66, 0.52, 0.18, 'square', 0.2);
        return 1150;

      case 'sunrise':
        // Warm ascending chord arpeggio
        this._playTone(392.0, 0.0, 0.75, 'sine', 0.35);
        this._playTone(493.88, 0.22, 0.75, 'sine', 0.35);
        this._playTone(587.33, 0.44, 0.85, 'sine', 0.38);
        this._playTone(783.99, 0.66, 1.05, 'triangle', 0.32);
        return 2100;

      case 'chime':
      default:
        // Friendly, clear melodic chime
        this._playTone(523.25, 0.0, 0.5, 'sine', 0.42);
        this._playTone(659.25, 0.18, 0.5, 'sine', 0.42);
        this._playTone(783.99, 0.36, 0.7, 'triangle', 0.45);
        this._playTone(1046.5, 0.62, 0.9, 'sine', 0.36);
        return 1850;
    }
  }

  /**
   * Start looping the chosen alarm sound until stop() is called.
   * soundId 'custom' plays the user's file; if it is missing or blocked, the chime plays instead.
   */
  startLoop(soundId = 'chime') {
    this.stop();
    this.unlock();
    this.isPlaying = true;

    if (soundId === 'custom' && this.customEl) {
      const el = this.customEl;
      el.loop = true;
      el.muted = false;
      el.volume = this.volume;
      try { el.currentTime = 0; } catch (_) { /* ignore */ }
      const p = el.play();
      if (p && p.catch) p.catch(() => { if (this.isPlaying) this._synthLoop('chime'); });
      return;
    }
    this._synthLoop(soundId === 'custom' ? 'chime' : soundId);
  }

  _synthLoop(soundId) {
    const tick = () => {
      if (!this.isPlaying) return;
      const delay = this._playPattern(soundId);
      this.loopTimer = window.setTimeout(tick, delay);
    };
    tick();
  }

  /**
   * Play a short preview (one cycle) for testing or sound selection.
   */
  playOnce(soundId = 'chime') {
    this.unlock();
    if (soundId === 'custom' && this.customEl) {
      this.startLoop('custom');
      window.clearTimeout(this.customTimer);
      this.customTimer = window.setTimeout(() => this.stop(), 5000);
      return 5000;
    }
    return this._playPattern(soundId === 'custom' ? 'chime' : soundId);
  }

  /**
   * Immediately stop any looping alarm audio.
   */
  stop() {
    this.isPlaying = false;
    window.clearTimeout(this.customTimer);
    if (this.customEl) { try { this.customEl.pause(); } catch (_) { /* ignore */ } }
    if (this.loopTimer !== null) {
      window.clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
  }
}

window.alarmAudio = new AlarmAudio();
