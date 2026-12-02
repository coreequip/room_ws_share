const DEFAULT_GRACE_MS = 5000;
const DEFAULT_COOLDOWN_MS = 10000;
// A second rebuild of the same connection within two minutes means the direct
// path keeps dying -- typically a firewall that lets a UDP flow start and kills
// it seconds later. ICE would pick that path again every time, so from then on
// the connection goes through the TURN relay.
const DEFAULT_ESCALATE_AFTER = 2;
const DEFAULT_ESCALATE_WINDOW_MS = 120000;

// Decides when a broken connection has been broken long enough to be worth
// rebuilding. Short outages heal on their own -- WebRTC recovers from a brief
// 'disconnected' without help -- so a restart only becomes due after the grace
// period, and never more often than the cooldown allows. Without that second
// rule a permanently unreachable peer would be rebuilt every single second.
export class RecoveryPolicy {
  constructor({
    graceMs = DEFAULT_GRACE_MS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    escalateAfter = DEFAULT_ESCALATE_AFTER,
    escalateWindowMs = DEFAULT_ESCALATE_WINDOW_MS,
    now = () => Date.now(),
  } = {}) {
    this.graceMs = graceMs;
    this.cooldownMs = cooldownMs;
    this.escalateAfter = escalateAfter;
    this.escalateWindowMs = escalateWindowMs;
    this.now = now;
    this._tracked = new Map(); // `${peerId}:${streamId}` -> { unhealthySince, lastRestart }
    // Kept apart from _tracked, which forgets a connection the moment it drops
    // out of the stats -- and a rebuild is exactly such a moment.
    this._rebuilds = new Map(); // `${peerId}:${streamId}` -> { times, relay }
  }

  // Called for every rebuild that actually happens. Says whether this one
  // should go through the relay, and whether that is new (escalated) -- the
  // caller logs the escalation once instead of on every later rebuild. Relay
  // sticks for the connection: a path that failed this way will fail again.
  noteRebuild(peerId, streamId, { relayRequested = false } = {}) {
    const at = this.now();
    const key = `${peerId}:${streamId}`;
    const entry = this._rebuilds.get(key) || { times: [], relay: false };
    this._rebuilds.set(key, entry);
    entry.times = [...entry.times.filter((time) => at - time < this.escalateWindowMs), at];

    if (entry.relay) return { relay: true, escalated: false };
    if (relayRequested || entry.times.length >= this.escalateAfter) {
      entry.relay = true;
      return { relay: true, escalated: true };
    }
    return { relay: false, escalated: false };
  }

  // Fed from the stats poll once a second; returns the connections to rebuild.
  update(entries) {
    const at = this.now();
    const due = [];
    const seen = new Set();

    for (const { peerId, streamId, healthy } of entries) {
      const key = `${peerId}:${streamId}`;
      seen.add(key);
      const tracked = this._get(key);

      if (healthy) {
        tracked.unhealthySince = null;
        continue;
      }
      if (tracked.unhealthySince === null) {
        tracked.unhealthySince = at;
        continue;
      }
      if (at - tracked.unhealthySince < this.graceMs) continue;
      if (!this._cooldownPassed(tracked, at)) continue;

      tracked.lastRestart = at;
      due.push({ peerId, streamId });
    }

    for (const key of this._tracked.keys()) {
      if (!seen.has(key)) this._tracked.delete(key);
    }
    return due;
  }

  // For restart requests arriving from the other side: several viewers of one
  // stream can ask at the same moment, and the sharer should rebuild once.
  allow(peerId, streamId) {
    const at = this.now();
    const tracked = this._get(`${peerId}:${streamId}`);
    if (!this._cooldownPassed(tracked, at)) return false;
    tracked.lastRestart = at;
    return true;
  }

  _get(key) {
    let tracked = this._tracked.get(key);
    if (!tracked) {
      tracked = { unhealthySince: null, lastRestart: null };
      this._tracked.set(key, tracked);
    }
    return tracked;
  }

  _cooldownPassed(tracked, at) {
    return tracked.lastRestart === null || at - tracked.lastRestart >= this.cooldownMs;
  }
}
