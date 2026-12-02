import { parsePaintMessage, withPeer } from './paint-protocol.js?v=c25ffc';

// paintChannels keys are `${peerId}:${streamId}`; split on the first colon
// only, since a streamId is itself `${clientId}-${timestamp}`.
function splitChannelKey(key) {
  const separator = key.indexOf(':');
  return [key.slice(0, separator), key.slice(separator + 1)];
}

// AV1 first, then VP9 profile 2, the rest of VP9 and everything else.
// Firefox (since 158) scales AV1 down to the negotiated level, and the default
// level-idx=5 (AV1 level 3.1) caps a screen share at roughly 720p. VP9 has no
// such cap, so where AV1 is level-capped it goes behind VP9.
export function orderVideoCodecs(codecs, { av1LevelCapped = false } = {}) {
  const av1 = [];
  const highProfile = [];
  const otherVp9 = [];
  const rest = [];
  for (const codec of codecs) {
    const mime = codec.mimeType.toLowerCase();
    const isVp9 = mime === 'video/vp9';
    if (mime === 'video/av1') av1.push(codec);
    else if (isVp9 && codec.sdpFmtpLine?.includes('profile-id=2')) highProfile.push(codec);
    else if (isVp9) otherVp9.push(codec);
    else rest.push(codec);
  }
  return av1LevelCapped
    ? [...highProfile, ...otherVp9, ...av1, ...rest]
    : [...av1, ...highProfile, ...otherVp9, ...rest];
}

function hasTurnServer(iceServers) {
  return iceServers.some(({ urls }) => [urls].flat().some((url) => /^turns?:/i.test(url)));
}

export class PeerManager {
  constructor({ resolveIceServers, signaling, onRemoteTrack, onConnectionStateChange, onTrackMuteChange, onPaintMessage, onPaintChannelStateChange }) {
    this.resolveIceServers = resolveIceServers;
    this.signaling = signaling;
    this.onRemoteTrack = onRemoteTrack;
    this.onConnectionStateChange = onConnectionStateChange;
    this.onTrackMuteChange = onTrackMuteChange;
    this.onPaintMessage = onPaintMessage;
    this.onPaintChannelStateChange = onPaintChannelStateChange;
    this.connections = new Map(); // peerId -> Map<streamId, RTCPeerConnection>
    this.pendingCandidates = new Map(); // `${peerId}:${streamId}` -> RTCIceCandidateInit[]
    this.statsHistory = new Map(); // `${peerId}:${streamId}` -> { bytes, timestamp } for bitrate deltas
    this.paintChannels = new Map(); // `${peerId}:${streamId}` -> RTCDataChannel
    this.relayOnly = new Set(); // `${peerId}:${streamId}` whose direct path keeps dying

    signaling.on('offer', ({ from, streamId, sdp }) => this._handleOffer(from, streamId, sdp));
    signaling.on('answer', ({ from, streamId, sdp }) => this._handleAnswer(from, streamId, sdp));
    signaling.on('ice', ({ from, streamId, candidate }) => this._handleIce(from, streamId, candidate));
    signaling.on('stop', ({ streamId }) => this._handleStop(streamId));
    signaling.on('memberLeave', (peerId) => this._handlePeerLeave(peerId));
  }

  async startSharing(stream, streamId) {
    const targets = this.signaling.members.filter((id) => id !== this.signaling.clientId);
    await Promise.all(targets.map((peerId) => this._createOutgoing(peerId, streamId, stream)));
  }

  async addLateJoiner(peerId, streamId, stream) {
    await this._createOutgoing(peerId, streamId, stream);
  }

  // Every later connection for this peer and stream is built relay-only. Set
  // on both sides: the sharer for its offer, the viewer for its answer, so
  // either one escalating is enough to keep the traffic off the direct path.
  useRelay(peerId, streamId) {
    this.relayOnly.add(`${peerId}:${streamId}`);
  }

  stopSharing(streamId) {
    this._handleStop(streamId);
    this.signaling.sendStop(streamId);
  }

  sendPaint(peerId, streamId, message) {
    const channel = this.paintChannels.get(`${peerId}:${streamId}`);
    if (!channel || channel.readyState !== 'open') return;
    channel.send(JSON.stringify(message));
  }

  // Relays a paint message the sharer received from one viewer on to every
  // other viewer of the same stream, so everyone sees the same overlay the
  // sharer does. The author is skipped -- it already rendered the message
  // locally the moment it drew it, and echoing it back would double-render.
  broadcastPaint(streamId, originPeerId, message) {
    const payload = JSON.stringify(withPeer(message, originPeerId));
    for (const [key, channel] of this.paintChannels) {
      const [peerId, channelStreamId] = splitChannelKey(key);
      if (channelStreamId !== streamId || peerId === originPeerId) continue;
      if (channel.readyState !== 'open') continue;
      channel.send(payload);
    }
  }

  _wirePaintChannel(peerId, streamId, channel) {
    const key = `${peerId}:${streamId}`;
    this.paintChannels.set(key, channel);
    channel.onopen = () => this.onPaintChannelStateChange?.(peerId, streamId, 'open');
    channel.onclose = () => this.onPaintChannelStateChange?.(peerId, streamId, 'closed');
    channel.onmessage = (event) => {
      const message = parsePaintMessage(event.data);
      if (message) this.onPaintMessage?.(peerId, streamId, message);
    };
  }

  async _createOutgoing(peerId, streamId, stream) {
    const pc = await this._createConnection(peerId, streamId);
    this._wirePaintChannel(peerId, streamId, pc.createDataChannel('paint'));
    stream.getTracks().forEach((track) => {
      const sender = pc.addTrack(track, stream);
      if (track.kind === 'video') {
        this._preferResolutionOverFramerate(sender);
        this._preferSharpCodec(pc, sender);
      }
    });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.signaling.sendOffer(peerId, streamId, pc.localDescription);
  }

  // degradationPreference belongs to the sender parameters as a whole; set per
  // encoding it is silently ignored.
  _preferResolutionOverFramerate(sender) {
    const params = sender.getParameters();
    params.degradationPreference = 'maintain-resolution';
    sender.setParameters(params).catch((err) => console.error('PeerManager: failed to set encoding parameters', err));
  }

  _preferSharpCodec(pc, sender) {
    if (typeof RTCRtpReceiver === 'undefined' || !RTCRtpReceiver.getCapabilities) return;
    const transceiver = pc.getTransceivers().find((t) => t.sender === sender);
    if (!transceiver || !('setCodecPreferences' in transceiver)) return;
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
    if (!codecs) return;

    const av1LevelCapped = typeof navigator !== 'undefined' && /\bFirefox\//.test(navigator.userAgent);
    transceiver.setCodecPreferences(orderVideoCodecs(codecs, { av1LevelCapped }));
  }

  async _handleOffer(from, streamId, sdp) {
    const pc = await this._createConnection(from, streamId);
    pc.ondatachannel = (event) => this._wirePaintChannel(from, streamId, event.channel);
    try {
      await pc.setRemoteDescription(sdp);
      await this._flushCandidates(from, streamId, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.signaling.sendAnswer(from, streamId, pc.localDescription);
    } catch (err) {
      console.error('PeerManager: failed to handle offer', err);
      this._cleanupConnection(from, streamId);
    }
  }

  async _handleAnswer(from, streamId, sdp) {
    const pc = this._getConnection(from, streamId);
    if (!pc) return;
    try {
      await pc.setRemoteDescription(sdp);
      await this._flushCandidates(from, streamId, pc);
    } catch (err) {
      console.error('PeerManager: failed to handle answer', err);
      this._cleanupConnection(from, streamId);
    }
  }

  async _handleIce(from, streamId, candidate) {
    const pc = this._getConnection(from, streamId);
    if (!pc || !pc.remoteDescription) {
      const key = `${from}:${streamId}`;
      const queue = this.pendingCandidates.get(key) || [];
      queue.push(candidate);
      this.pendingCandidates.set(key, queue);
      return;
    }
    // A rejected candidate is survivable -- a rebuilt connection always sees a
    // few stragglers from the one it replaced -- so the connection stays up.
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      console.error('PeerManager: failed to add ICE candidate', err);
    }
  }

  async _flushCandidates(peerId, streamId, pc) {
    const key = `${peerId}:${streamId}`;
    const queue = this.pendingCandidates.get(key) || [];
    this.pendingCandidates.delete(key);
    for (const candidate of queue) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        console.error('PeerManager: failed to add buffered ICE candidate', err);
      }
    }
  }

  _handleStop(streamId) {
    for (const [peerId, streams] of this.connections.entries()) {
      if (streams.has(streamId)) this._cleanupConnection(peerId, streamId);
    }
  }

  _handlePeerLeave(peerId) {
    const streams = this.connections.get(peerId);
    if (!streams) return;
    for (const [streamId, pc] of streams.entries()) {
      pc.close();
      this.onConnectionStateChange(peerId, streamId, 'closed');
      if (this.paintChannels.has(`${peerId}:${streamId}`)) {
        this.onPaintChannelStateChange?.(peerId, streamId, 'closed');
      }
    }
    const prefix = `${peerId}:`;
    for (const key of this.pendingCandidates.keys()) {
      if (key.startsWith(prefix)) this.pendingCandidates.delete(key);
    }
    for (const key of this.statsHistory.keys()) {
      if (key.startsWith(prefix)) this.statsHistory.delete(key);
    }
    for (const key of this.paintChannels.keys()) {
      if (key.startsWith(prefix)) this.paintChannels.delete(key);
    }
    for (const key of this.relayOnly) {
      if (key.startsWith(prefix)) this.relayOnly.delete(key);
    }
    this.connections.delete(peerId);
  }

  _cleanupConnection(peerId, streamId) {
    const streams = this.connections.get(peerId);
    if (streams) {
      const pc = streams.get(streamId);
      if (pc) {
        pc.close();
        this.onConnectionStateChange(peerId, streamId, 'closed');
      }
      streams.delete(streamId);
    }
    const key = `${peerId}:${streamId}`;
    if (this.paintChannels.has(key)) this.onPaintChannelStateChange?.(peerId, streamId, 'closed');
    this.pendingCandidates.delete(key);
    this.statsHistory.delete(key);
    this.paintChannels.delete(key);
    this.relayOnly.delete(key);
  }

  // Resolved per connection rather than once at startup: TURN credentials
  // expire, and a share started hours into a session needs fresh ones.
  async _createConnection(peerId, streamId) {
    const iceServers = await this.resolveIceServers();
    const existingStreams = this.connections.get(peerId);
    if (existingStreams && existingStreams.has(streamId)) {
      existingStreams.get(streamId).close();
    }
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: this._transportPolicy(peerId, streamId, iceServers) });
    if (!this.connections.has(peerId)) this.connections.set(peerId, new Map());
    this.connections.get(peerId).set(streamId, pc);

    pc.onicecandidate = (event) => {
      if (event.candidate) this.signaling.sendIce(peerId, streamId, event.candidate);
    };
    pc.ontrack = (event) => {
      this._wireRemoteTrack(peerId, streamId, event.track);
      this.onRemoteTrack(peerId, streamId, event.streams[0]);
    };
    pc.onconnectionstatechange = () => this.onConnectionStateChange(peerId, streamId, pc.connectionState);

    return pc;
  }

  _transportPolicy(peerId, streamId, iceServers) {
    if (!this.relayOnly.has(`${peerId}:${streamId}`)) return 'all';
    // Relay-only without a TURN server gathers no candidates at all; a flaky
    // direct path is still better than none.
    if (!hasTurnServer(iceServers)) {
      console.warn('PeerManager: relay wanted but no TURN server available, staying direct');
      return 'all';
    }
    return 'relay';
  }

  // A remote track reports 'mute' when the browser stops receiving media for
  // it. The connection can stay 'connected' throughout, so this is the only
  // signal that separates a frozen picture from a dead transport.
  _wireRemoteTrack(peerId, streamId, track) {
    track.addEventListener('mute', () => this.onTrackMuteChange?.(peerId, streamId, true));
    track.addEventListener('unmute', () => this.onTrackMuteChange?.(peerId, streamId, false));
  }

  _getConnection(peerId, streamId) {
    const streams = this.connections.get(peerId);
    return streams ? streams.get(streamId) : undefined;
  }

  async getConnectionStats() {
    const results = [];
    for (const [peerId, streams] of this.connections.entries()) {
      for (const [streamId, pc] of streams.entries()) {
        results.push(await this._summarizeStats(peerId, streamId, pc));
      }
    }
    return results;
  }

  async _summarizeStats(peerId, streamId, pc) {
    const report = await pc.getStats();
    const summary = {
      peerId,
      streamId,
      connectionState: pc.connectionState,
      iceConnectionState: pc.iceConnectionState,
      iceTransportPolicy: pc.getConfiguration?.().iceTransportPolicy,
    };
    let codecId = null;
    let localCandidateId = null;
    let remoteCandidateId = null;
    let bytes = null;
    let timestamp = null;

    for (const stat of report.values()) {
      if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
        summary.direction = 'outbound';
        summary.frameWidth = stat.frameWidth;
        summary.frameHeight = stat.frameHeight;
        summary.framesPerSecond = stat.framesPerSecond;
        summary.qualityLimitationReason = stat.qualityLimitationReason;
        summary.frames = stat.framesEncoded;
        summary.keyFrames = stat.keyFramesEncoded;
        summary.pliCount = stat.pliCount;
        summary.nackCount = stat.nackCount;
        codecId = stat.codecId;
        bytes = stat.bytesSent;
        timestamp = stat.timestamp;
      } else if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
        summary.direction = 'inbound';
        summary.frameWidth = stat.frameWidth;
        summary.frameHeight = stat.frameHeight;
        summary.framesPerSecond = stat.framesPerSecond;
        summary.packetsLost = stat.packetsLost;
        summary.packetsReceived = stat.packetsReceived;
        summary.frames = stat.framesDecoded;
        summary.keyFrames = stat.keyFramesDecoded;
        summary.freezeCount = stat.freezeCount;
        summary.framesDropped = stat.framesDropped;
        summary.pliCount = stat.pliCount;
        summary.nackCount = stat.nackCount;
        codecId = stat.codecId;
        bytes = stat.bytesReceived;
        timestamp = stat.timestamp;
      } else if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') {
        summary.currentRoundTripTime = stat.currentRoundTripTime;
        localCandidateId = stat.localCandidateId;
        remoteCandidateId = stat.remoteCandidateId;
      }
    }

    if (codecId && report.has(codecId)) {
      const codec = report.get(codecId);
      summary.codec = codec.mimeType;
      summary.codecParams = codec.sdpFmtpLine;
    }
    if (localCandidateId && report.has(localCandidateId)) {
      summary.localCandidateType = report.get(localCandidateId).candidateType;
    }
    if (remoteCandidateId && report.has(remoteCandidateId)) {
      summary.remoteCandidateType = report.get(remoteCandidateId).candidateType;
    }

    const key = `${peerId}:${streamId}`;
    if (bytes !== null) summary.bytes = bytes;
    if (bytes !== null && timestamp !== null) {
      const previous = this.statsHistory.get(key);
      if (previous) {
        const deltaBytes = bytes - previous.bytes;
        const deltaMs = timestamp - previous.timestamp;
        if (deltaMs > 0) summary.bitrateKbps = Math.max(0, Math.round((deltaBytes * 8) / deltaMs));
      }
      this.statsHistory.set(key, { bytes, timestamp });
    }

    return summary;
  }
}
