import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { getValidToken } from './api';
import { getWsUrl } from './config';

// ---------------------------------------------------------------------------
// Audio diagnostics toggle. Set to true if low-level playback troubleshooting is needed.
// ---------------------------------------------------------------------------
const DIAG_AUDIO = true;
let diagSegmentCounter = 0;

function diagNextSegmentId(): number {
  diagSegmentCounter += 1;
  return diagSegmentCounter;
}

function diagLog(label: string, detail?: unknown) {
  if (!DIAG_AUDIO) return;
  console.log(`[DIAG] ${new Date().toISOString().slice(11, 23)} ${label}`, detail ?? '');
}

// Reads whatever the player object exposes, without assuming field names exist.
function diagSnapshot(player: any): string {
  const out: Record<string, unknown> = {};
  for (const key of ['playing', 'isLoaded', 'isBuffering', 'muted', 'volume', 'currentTime', 'duration', 'playbackRate', 'paused']) {
    try {
      const value = player?.[key];
      if (value !== undefined && typeof value !== 'function') out[key] = value;
    } catch (err: any) {
      out[key] = `<error ${err?.message || err}>`;
    }
  }
  return JSON.stringify(out);
}

export async function forceLoudspeakerAudio(): Promise<void> {
  const mode = {
    playsInSilentMode: true,
    shouldRouteThroughEarpiece: false,
    interruptionMode: 'doNotMix',
  } as const;
  try {
    await setAudioModeAsync(mode);
    console.log('[Mobile Audio Mode]: Audio mode forced to loudspeaker & exclusive focus.');
    diagLog('audio mode set OK', JSON.stringify(mode));
  } catch (err: any) {
    console.warn('[Mobile Audio Mode]: Could not set audio mode:', err?.message || err);
    diagLog('audio mode FAILED', err?.message || String(err));
  }
}

type VoiceCallbacks = {
  onReady: (capSeconds: number) => void;
  onCapReached: () => void;
  onError: (reason: string) => void;
  onClose: (reason?: string | number) => void;
  onTranscript?: (text: string) => void;
  onStateChange?: (state: 'listening' | 'thinking' | 'speaking') => void;
  onNetworkNotice?: (message: string) => void;
};

// 24000 Hz, 16-bit mono PCM = 48000 bytes/sec
// ~300ms initial buffer = 14400 bytes -> instant early playback start on first burst
const INITIAL_BUFFER_BYTES = 14400;
// ~1.2s chunk buffer = 57600 bytes -> unifies turn chunks into single smooth WAV tracks
const CHUNK_BUFFER_BYTES = 57600;

const MAX_SEGMENT_RETRIES = 2;
const SEGMENT_START_STALL_MS = 1500;
const SEGMENT_RETRY_DELAY_MS = 80;
const TURN_FINISH_WATCHDOG_MS = 4000;

export type VoiceSessionOptions = {
  segmentStartStallMs?: number;
  retryDelayMs?: number;
  turnFinishWatchdogMs?: number;
};

function createWavBase64(pcmBinary: string): string {
  const pcmBytesLength = pcmBinary.length;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);

  // RIFF header ("RIFF")
  view.setUint8(0, 0x52); view.setUint8(1, 0x49); view.setUint8(2, 0x46); view.setUint8(3, 0x46);
  view.setUint32(4, 36 + pcmBytesLength, true);
  // WAVE header ("WAVE")
  view.setUint8(8, 0x57); view.setUint8(9, 0x41); view.setUint8(10, 0x56); view.setUint8(11, 0x45);

  // fmt subchunk ("fmt ")
  view.setUint8(12, 0x66); view.setUint8(13, 0x6d); view.setUint8(14, 0x74); view.setUint8(15, 0x20);
  view.setUint32(16, 16, true);        // Subchunk1Size = 16 (PCM)
  view.setUint16(20, 1, true);         // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true);         // NumChannels = 1 (mono)
  view.setUint32(24, 24000, true);     // SampleRate = 24000 Hz
  view.setUint32(28, 24000 * 2, true); // ByteRate = 24000 * 1 * 16/8 = 48000
  view.setUint16(32, 2, true);         // BlockAlign = 1 * 16/8 = 2
  view.setUint16(34, 16, true);        // BitsPerSample = 16

  // data subchunk ("data")
  view.setUint8(36, 0x64); view.setUint8(37, 0x61); view.setUint8(38, 0x74); view.setUint8(39, 0x61);
  view.setUint32(40, pcmBytesLength, true);

  const headerBytes = new Uint8Array(header);
  let binaryHeader = '';
  for (let i = 0; i < headerBytes.length; i++) {
    binaryHeader += String.fromCharCode(headerBytes[i]);
  }

  return btoa(binaryHeader + pcmBinary);
}

export class VoiceSession {
  private ws: WebSocket | null = null;
  private activePlayer: any = null;
  private preloadedNextPlayer: any = null;
  private preloadedNextUri: string | null = null;
  private callbacks: VoiceCallbacks | null = null;
  private speechSubscriptions: any[] = [];
  private lastSentTranscript = '';
  private isSessionActive = false;
  private isStartingSpeech = false;
  private pendingSpeechRestart = false;
  private speechSilenceTimer: any = null;
  private thinkingWatchdogTimer: any = null;
  private segmentStartTimer: any = null;
  private retryTimer: any = null;
  private turnFinishWatchdogTimer: any = null;
  private currentTurnId = 0;
  private playbackGeneration = 0;

  // Streaming Audio Queue State
  private audioQueue: string[] = [];
  private accumulatedPcmBinary = '';
  private currentSegmentUri: string | null = null;
  private currentSegmentRetries = 0;
  private currentSegmentStartedPlaying = false;
  private hasStartedPlayback = false;
  private isPlayingQueue = false;
  private receivedChunkCount = 0;
  private isTurnComplete = false;
  private hasLoggedPlaybackStart = false;

  // Timing config (overridable in unit tests)
  private readonly segmentStartStallMs: number;
  private readonly retryDelayMs: number;
  private readonly turnFinishWatchdogMs: number;

  // Diagnostic Timers & Handoff Metrics
  private promptSentTime = 0;
  private firstChunkTime = 0;
  private lastSegmentFinishTime = 0;
  private currentSegmentPreloadTime = 0;

  constructor(options: VoiceSessionOptions = {}) {
    this.segmentStartStallMs = options.segmentStartStallMs ?? SEGMENT_START_STALL_MS;
    this.retryDelayMs = options.retryDelayMs ?? SEGMENT_RETRY_DELAY_MS;
    this.turnFinishWatchdogMs = options.turnFinishWatchdogMs ?? TURN_FINISH_WATCHDOG_MS;
  }

  getLastTranscript(): string {
    return this.lastSentTranscript;
  }

  private isKidskoActivelySpeakingAudio(): boolean {
    return (
      this.isPlayingQueue ||
      this.audioQueue.length > 0 ||
      this.preloadedNextPlayer !== null ||
      this.activePlayer !== null ||
      (this.hasStartedPlayback && !this.isTurnComplete)
    );
  }

  private isKidskoSpeaking(): boolean {
    return this.isKidskoActivelySpeakingAudio() || this.promptSentTime > 0;
  }

  async start(callbacks: VoiceCallbacks, studentId?: string) {
    const token = await getValidToken();
    if (!token) {
      callbacks.onError('Not authenticated');
      return;
    }

    this.callbacks = callbacks;
    this.isSessionActive = true;
    forceLoudspeakerAudio().catch(() => {});
    const studentParam = studentId ? `&studentId=${studentId}` : '';
    const socketUrl = `${getWsUrl()}/ws/voice?token=${token}${studentParam}`;
    console.log('Connecting Voice WebSocket to:', socketUrl);
    this.ws = new WebSocket(socketUrl);

    this.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'ready') {
          console.log(`[Mobile WS Ready Frame]: Session cap = ${msg.capSeconds}s`);
          this.callbacks?.onStateChange?.('listening');
          callbacks.onReady(msg.capSeconds);
        } else if (msg.type === 'cap_reached') {
          console.log('[Mobile WS Cap Reached Frame]: Server sent cap_reached signal.');
          this.isSessionActive = false;
          this.stopSpeechRecognition();
          this.stopAudioPlayback();
          callbacks.onCapReached();
        } else if (msg.type === 'error') {
          console.error('[Mobile WS Error Frame]: Server error =', msg.reason);
          callbacks.onError(msg.reason);
        } else if (msg.type === 'audio') {
          if (typeof msg.turnId === 'number' && msg.turnId !== this.currentTurnId) {
            console.log(`[Mobile Audio] Discarding stray audio chunk from old turn ${msg.turnId} (current turnId: ${this.currentTurnId})`);
            return;
          }
          const turnId = this.currentTurnId;
          this.receivedChunkCount++;
          if (this.thinkingWatchdogTimer) {
            clearTimeout(this.thinkingWatchdogTimer);
            this.thinkingWatchdogTimer = null;
          }
          if (this.receivedChunkCount === 1) {
            this.firstChunkTime = Date.now();
            const latencyToFirstChunk = this.promptSentTime > 0 ? this.firstChunkTime - this.promptSentTime : 0;
            console.log(`[Mobile Audio] First chunk received: +${latencyToFirstChunk} ms after prompt sent`);
          }

          // Append incoming chunk to binary PCM accumulator
          this.accumulatedPcmBinary += atob(msg.data);

          // Check if initial buffer threshold (~400ms) reached to start streaming playback
          if (!this.hasStartedPlayback) {
            if (this.accumulatedPcmBinary.length >= INITIAL_BUFFER_BYTES) {
              this.flushBufferedPcmToQueue();
              this.startAudioQueuePlayback();
            }
          } else {
            // Once streaming has started, flush chunks whenever chunk threshold (~1.6s) is reached
            if (this.accumulatedPcmBinary.length >= CHUNK_BUFFER_BYTES) {
              this.flushBufferedPcmToQueue();
              if (!this.isPlayingQueue) {
                this.playNextAudioSegment();
              } else if (this.currentSegmentStartedPlaying && !this.preloadedNextPlayer) {
                this.preloadNextSegment();
              }
            }
          }
        } else if (msg.type === 'turn_complete') {
          if (typeof msg.turnId === 'number' && msg.turnId !== this.currentTurnId) {
            console.log(`[Mobile Audio] Discarding stray turn_complete frame from old turn ${msg.turnId} (current turnId: ${this.currentTurnId})`);
            return;
          }
          const turnCompleteTime = Date.now();
          const latencyToTurnComplete = this.promptSentTime > 0 ? turnCompleteTime - this.promptSentTime : 0;
          console.log(`[Mobile Audio] Turn complete: +${latencyToTurnComplete} ms after prompt sent. Total chunks collected = ${this.receivedChunkCount}`);

          // Ignore stray turn_complete frames from cancelled turns with 0 chunks
          if (this.receivedChunkCount === 0 && !this.hasStartedPlayback) {
            console.log('[Mobile Audio] Ignoring turn_complete frame from cancelled turn (0 chunks collected).');
            return;
          }

          this.isTurnComplete = true;

          // Flush any remaining accumulated PCM bytes
          if (this.accumulatedPcmBinary.length > 0) {
            this.flushBufferedPcmToQueue(true);
          }

          // If playback hasn't started yet (e.g. short 1-chunk reply), start it now
          if (!this.hasStartedPlayback) {
            this.startAudioQueuePlayback();
          } else if (!this.isPlayingQueue) {
            this.playNextAudioSegment();
          } else if (this.currentSegmentStartedPlaying && !this.preloadedNextPlayer) {
            this.preloadNextSegment();
          }

          // Conservative watchdog: recover if server finished turn and nothing is actively playing
          if (this.isPlayingQueue && !this.currentSegmentStartedPlaying) {
            this.armTurnFinishWatchdog();
          }
        } else if (msg.type === 'text') {
          callbacks.onTranscript?.(msg.data);
        }
      } catch (err) {
        console.error('Error parsing WebSocket message:', err);
      }
    };

    this.ws.onclose = (e) => {
      console.log(`[Mobile WebSocket Closed Event]: Code=${e.code}, Reason="${e.reason || 'None'}"`);
      this.isSessionActive = false;
      this.stopSpeechRecognition();
      this.stopAudioPlayback();
      callbacks.onClose(e.reason || e.code);
    };

    this.ws.onerror = (e: any) => {
      console.error('[Mobile WebSocket Error Event]:', e?.message || e);
      callbacks.onError(e?.message || 'Connection error');
    };

    await this.startSpeechRecognition();
  }

  sendVideoFrame(base64Jpeg: string) {
    if (this.ws?.readyState === WebSocket.OPEN && this.isSessionActive) {
      this.ws.send(JSON.stringify({ type: 'video_frame', data: base64Jpeg }));
    }
  }

  interrupt() {
    if (!this.isSessionActive) return;
    console.log('[Mobile Voice Input]: User explicitly requested interruption of Kidsko playback.');
    this.stopAudioPlayback();
    this.resetTurnState();
    this.lastSentTranscript = '';
    this.callbacks?.onStateChange?.('listening');
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'interrupt', turnId: this.currentTurnId }));
    }
    this.restartSpeechRecognition();
  }

  private resetTurnState() {
    this.currentTurnId++;
    if (this.speechSilenceTimer) {
      clearTimeout(this.speechSilenceTimer);
      this.speechSilenceTimer = null;
    }
    if (this.thinkingWatchdogTimer) {
      clearTimeout(this.thinkingWatchdogTimer);
      this.thinkingWatchdogTimer = null;
    }
    this.stopAudioPlayback();
    this.pendingSpeechRestart = false;
    this.promptSentTime = 0;
    this.firstChunkTime = 0;
    this.lastSegmentFinishTime = 0;
    this.currentSegmentPreloadTime = 0;
    this.receivedChunkCount = 0;
    this.accumulatedPcmBinary = '';
    this.audioQueue = [];
    this.hasStartedPlayback = false;
    this.isPlayingQueue = false;
    this.isTurnComplete = false;
    this.hasLoggedPlaybackStart = false;
  }

  private startThinkingWatchdog(timeoutMs = 8000) {
    if (this.thinkingWatchdogTimer) clearTimeout(this.thinkingWatchdogTimer);
    this.thinkingWatchdogTimer = setTimeout(() => {
      if (this.isSessionActive && !this.hasStartedPlayback && !this.isTurnComplete) {
        console.warn(`[Mobile Voice Input] ⚠️ ${Math.round(timeoutMs / 1000)}s Thinking Watchdog Timer fired: Gemini response stalled.`);
        this.promptSentTime = 0;
        this.callbacks?.onStateChange?.('listening');
        this.callbacks?.onNetworkNotice?.('Network response taking longer than usual. Speak again or tap End Call.');
        this.restartSpeechRecognition();
      }
    }, timeoutMs);
  }

  private clearPlaybackTimers() {
    if (this.segmentStartTimer) {
      clearTimeout(this.segmentStartTimer);
      this.segmentStartTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.turnFinishWatchdogTimer) {
      clearTimeout(this.turnFinishWatchdogTimer);
      this.turnFinishWatchdogTimer = null;
    }
  }

  private safeRemovePlayer(player: any) {
    if (!player) return;
    try {
      player.remove();
    } catch { }
  }

  private stopAudioPlayback() {
    if (this.activePlayer || this.preloadedNextPlayer || this.audioQueue.length > 0 || this.isPlayingQueue) {
      console.log('[Mobile Turn Interrupted]: Discarding queued audio and stopping active/preloaded players.');
    }
    diagLog('stopAudioPlayback() called');
    this.playbackGeneration++;
    this.clearPlaybackTimers();
    this.audioQueue = [];
    this.accumulatedPcmBinary = '';
    this.currentSegmentUri = null;
    this.currentSegmentRetries = 0;
    this.currentSegmentStartedPlaying = false;
    this.preloadedNextUri = null;
    this.hasStartedPlayback = false;
    this.isPlayingQueue = false;
    this.lastSegmentFinishTime = 0;
    this.currentSegmentPreloadTime = 0;

    if (this.activePlayer) {
      this.safeRemovePlayer(this.activePlayer);
      this.activePlayer = null;
    }

    if (this.preloadedNextPlayer) {
      this.safeRemovePlayer(this.preloadedNextPlayer);
      this.preloadedNextPlayer = null;
    }
  }

  private restartSpeechRecognition() {
    if (!this.isSessionActive || this.ws?.readyState !== WebSocket.OPEN) return;
    this.callbacks?.onStateChange?.('listening');
    setTimeout(() => {
      if (this.isSessionActive && this.ws?.readyState === WebSocket.OPEN && !this.isKidskoSpeaking()) {
        try {
          console.log('[SpeechRec Lifecycle]: Starting fresh speech recognition session...');
          this.startSpeechRecognition();
        } catch (err: any) {
          console.error('[SpeechRec Lifecycle]: Error restarting speech recognition:', err?.message || err);
        }
      }
    }, 300);
  }

  private finalizeSpokenTurn(transcript: string) {
    if (this.speechSilenceTimer) {
      clearTimeout(this.speechSilenceTimer);
      this.speechSilenceTimer = null;
    }

    const cleanTranscript = transcript?.trim();
    if (
      cleanTranscript &&
      cleanTranscript.length > 0 &&
      cleanTranscript.toLowerCase() !== this.lastSentTranscript.toLowerCase() &&
      this.ws?.readyState === WebSocket.OPEN
    ) {
      // 1. Immediately stop speech recognition while Kidsko thinks and speaks
      this.stopSpeechRecognition();
      this.resetTurnState();
      this.callbacks?.onStateChange?.('thinking');
      this.promptSentTime = Date.now();
      this.startThinkingWatchdog();
      console.log(`[Mobile Voice Input] Finalized spoken turn -> Sending prompt to Gemini Live (turnId=${this.currentTurnId}):`, cleanTranscript);
      this.lastSentTranscript = cleanTranscript;
      this.ws.send(JSON.stringify({ type: 'text_prompt', data: cleanTranscript, turnId: this.currentTurnId }));
    }
  }

  private async startSpeechRecognition() {
    if (!this.isSessionActive || this.isStartingSpeech) return;
    this.isStartingSpeech = true;

    try {
      const perm = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (!perm.granted) {
        console.warn('[SpeechRec Lifecycle]: Permission not granted');
        this.isStartingSpeech = false;
        return;
      }

      this.clearSpeechSubscriptions();

      const subStart = ExpoSpeechRecognitionModule.addListener('start', () => {
        console.log('[SpeechRec Lifecycle]: Started listening for spoken user turns...');
        diagLog('speech recogniser START event');
        this.callbacks?.onStateChange?.('listening');
      });

      const subResult = ExpoSpeechRecognitionModule.addListener('result', (event: any) => {
        const transcript = event.results?.[0]?.transcript?.trim();
        const isFinal = event.isFinal || event.results?.[0]?.isFinal;

        if (!transcript || transcript.length <= 1) return;

        // Ignore incoming speech results if Kidsko is already thinking or speaking
        if (this.isKidskoSpeaking()) {
          console.log('[SpeechRec Lifecycle] Ignoring speech result while Kidsko is speaking/thinking:', transcript);
          return;
        }

        // Ignore duplicate transcript that matches what was already sent
        if (this.lastSentTranscript && transcript.toLowerCase() === this.lastSentTranscript.toLowerCase()) {
          console.log('[SpeechRec Lifecycle] Ignoring duplicate transcript matching last sent:', transcript);
          return;
        }

        // Real-time live transcript streaming to UI screen
        this.callbacks?.onTranscript?.(transcript);

        if (isFinal) {
          this.finalizeSpokenTurn(transcript);
        } else {
          // Snappy 2.5s speech pause detection for conversational turn-taking
          if (this.speechSilenceTimer) clearTimeout(this.speechSilenceTimer);
          this.speechSilenceTimer = setTimeout(() => {
            console.log('[Mobile Voice Input] Speech pause detected -> Finalizing spoken turn:', transcript);
            this.finalizeSpokenTurn(transcript);
          }, 2500);
        }
      });

      const subEnd = ExpoSpeechRecognitionModule.addListener('end', () => {
        console.log('[SpeechRec Lifecycle]: Recognition cycle ended natively.');
        diagLog('speech recogniser END event');
        if (this.isSessionActive && this.ws?.readyState === WebSocket.OPEN) {
          if (this.isKidskoSpeaking()) {
            console.log('[SpeechRec Lifecycle]: Kidsko is speaking/thinking -> Deferring speech recognition restart until playback finishes.');
            this.pendingSpeechRestart = true;
          } else {
            console.log('[SpeechRec Lifecycle]: Kidsko is idle -> Auto-restarting speech recognition for next user turn...');
            this.restartSpeechRecognition();
          }
        }
      });

      const subError = ExpoSpeechRecognitionModule.addListener('error', (event: any) => {
        const isNormalSilence = event.error === 'no-speech' || event.error === 'no-match';
        if (isNormalSilence) {
          console.log('[SpeechRec Lifecycle]: Speech engine idle timeout (no speech detected).');
        } else {
          console.warn('[SpeechRec Lifecycle]: Speech rec error event =', event.error, event.message);
        }

        if (this.isSessionActive && this.ws?.readyState === WebSocket.OPEN && event.error !== 'no-match') {
          if (this.isKidskoSpeaking()) {
            console.log('[SpeechRec Lifecycle]: Error event during playback -> Deferring speech recognition restart.');
            this.pendingSpeechRestart = true;
          } else {
            this.restartSpeechRecognition();
          }
        }
      });

      this.speechSubscriptions = [subStart, subResult, subEnd, subError];

      ExpoSpeechRecognitionModule.start({
        lang: 'en-US',
        interimResults: true,
        continuous: true,
      });
    } catch (err: any) {
      console.error('[SpeechRec Lifecycle]: Start exception =', err?.message || err);
    } finally {
      this.isStartingSpeech = false;
    }
  }

  private clearSpeechSubscriptions() {
    if (this.speechSilenceTimer) {
      clearTimeout(this.speechSilenceTimer);
      this.speechSilenceTimer = null;
    }
    for (const sub of this.speechSubscriptions) {
      try {
        sub.remove();
      } catch { }
    }
    this.speechSubscriptions = [];
  }

  private stopSpeechRecognition() {
    console.log('[SpeechRec Lifecycle]: Stopping speech recognition and cleaning listeners...');
    diagLog('speech recogniser stop() called');
    this.clearSpeechSubscriptions();
    try {
      ExpoSpeechRecognitionModule.stop();
    } catch { }
  }

  private flushBufferedPcmToQueue(forceAll = false) {
    if (this.accumulatedPcmBinary.length === 0) return;

    let bytesPerSegment = CHUNK_BUFFER_BYTES;
    if (!this.hasStartedPlayback) {
      bytesPerSegment = INITIAL_BUFFER_BYTES;
    }

    while (this.accumulatedPcmBinary.length > 0) {
      if (!forceAll && this.accumulatedPcmBinary.length < bytesPerSegment) {
        break; // Keep partial buffer until more chunks arrive or turn completes
      }

      const pcmSegmentLength = forceAll
        ? this.accumulatedPcmBinary.length
        : Math.min(bytesPerSegment, this.accumulatedPcmBinary.length);

      const pcmSegmentBinary = this.accumulatedPcmBinary.slice(0, pcmSegmentLength);
      this.accumulatedPcmBinary = this.accumulatedPcmBinary.slice(pcmSegmentLength);

      const wavBase64 = createWavBase64(pcmSegmentBinary);
      this.audioQueue.push(`data:audio/wav;base64,${wavBase64}`);
    }
  }

  private startAudioQueuePlayback() {
    if (this.isPlayingQueue) return;
    this.hasStartedPlayback = true;
    this.callbacks?.onStateChange?.('speaking');
    diagLog(`startAudioQueuePlayback queued=${this.audioQueue.length}`);
    forceLoudspeakerAudio().catch(() => {});
    this.playNextAudioSegment();
  }

  private configurePlayer(player: any) {
    try {
      player.volume = 1.0;
      if (typeof (player as any).setPlaybackRate === 'function') (player as any).setPlaybackRate(1.0);
      else if (typeof (player as any).setRate === 'function') (player as any).setRate(1.0);
      else (player as any).playbackRate = 1.0;
    } catch { }
  }

  private preloadNextSegment() {
    if (!this.currentSegmentStartedPlaying || this.preloadedNextPlayer || this.audioQueue.length === 0) return;

    const nextSegmentUri = this.audioQueue.shift()!;
    try {
      const player = createAudioPlayer({ uri: nextSegmentUri });
      this.configurePlayer(player);
      this.preloadedNextPlayer = player;
      this.preloadedNextUri = nextSegmentUri;
      this.currentSegmentPreloadTime = Date.now();
    } catch (err) {
      console.error('[Mobile Audio Preload Error]: Could not pre-create audio player:', err);
      this.audioQueue.unshift(nextSegmentUri);
    }
  }

  private finishTurnPlayback() {
    this.playbackGeneration++;
    this.clearPlaybackTimers();
    if (this.activePlayer) {
      this.safeRemovePlayer(this.activePlayer);
      this.activePlayer = null;
    }
    if (this.preloadedNextPlayer) {
      this.safeRemovePlayer(this.preloadedNextPlayer);
      this.preloadedNextPlayer = null;
    }
    this.preloadedNextUri = null;
    this.audioQueue = [];
    this.accumulatedPcmBinary = '';
    this.currentSegmentUri = null;
    this.currentSegmentRetries = 0;
    this.currentSegmentStartedPlaying = false;
    this.isPlayingQueue = false;

    const playbackEndTime = Date.now();
    const totalTurnTime = this.promptSentTime > 0 ? playbackEndTime - this.promptSentTime : 0;
    console.log(`[Mobile Audio] Playback finished: +${totalTurnTime} ms after prompt sent. Session remains WAITING FOR NEXT USER TURN.`);
    this.promptSentTime = 0;
    this.lastSentTranscript = '';
    this.callbacks?.onStateChange?.('listening');

    // Trigger speech recognition restart after Kidsko has finished speaking
    this.pendingSpeechRestart = false;
    console.log('[SpeechRec Lifecycle]: Playback finished -> Triggering speech recognition restart for next user turn...');
    this.restartSpeechRecognition();
  }

  private armTurnFinishWatchdog() {
    if (!this.isSessionActive || !this.isTurnComplete || this.turnFinishWatchdogTimer) return;
    const turnId = this.currentTurnId;
    this.turnFinishWatchdogTimer = setTimeout(() => {
      this.turnFinishWatchdogTimer = null;
      if (
        !this.isSessionActive ||
        turnId !== this.currentTurnId ||
        !this.isTurnComplete ||
        this.currentSegmentStartedPlaying
      ) {
        return;
      }
      console.warn(
        `[Mobile Audio Watchdog] Turn complete but no audio played for ${this.turnFinishWatchdogMs}ms -> finishing turn & restarting mic.`
      );
      this.finishTurnPlayback();
    }, this.turnFinishWatchdogMs);
  }

  private scheduleRetryOrSkip(segmentUri: string, turnId: number) {
    if (!this.isSessionActive || turnId !== this.currentTurnId) return;

    if (this.currentSegmentRetries < MAX_SEGMENT_RETRIES) {
      this.currentSegmentRetries += 1;
      console.warn(
        `[Mobile Audio Retry] Recreating player (attempt ${this.currentSegmentRetries}/${MAX_SEGMENT_RETRIES})`
      );
      if (this.isTurnComplete) {
        this.armTurnFinishWatchdog();
      }
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.isSessionActive || turnId !== this.currentTurnId) return;
        this.playSegmentWithRetry(segmentUri);
      }, this.retryDelayMs);
    } else {
      console.warn(`[Mobile Audio Skip] Skipping unplayable segment after ${MAX_SEGMENT_RETRIES} retries.`);
      this.currentSegmentUri = null;
      this.currentSegmentRetries = 0;
      this.playNextAudioSegment();
    }
  }

  private handleActivePlayerFailure(failedPlayer: any, segmentUri: string, turnId: number, gen: number) {
    if (
      gen !== this.playbackGeneration ||
      turnId !== this.currentTurnId ||
      !this.isSessionActive ||
      this.activePlayer !== failedPlayer
    ) {
      return;
    }
    this.playbackGeneration++;
    if (this.segmentStartTimer) {
      clearTimeout(this.segmentStartTimer);
      this.segmentStartTimer = null;
    }
    this.activePlayer = null;
    this.currentSegmentStartedPlaying = false;
    this.safeRemovePlayer(failedPlayer);
    this.scheduleRetryOrSkip(segmentUri, turnId);
  }

  private playNextAudioSegment() {
    let playerToPlay: any = null;
    let segmentUri: string | null = null;
    const isPreloaded = !!this.preloadedNextPlayer;

    if (isPreloaded) {
      playerToPlay = this.preloadedNextPlayer;
      segmentUri = this.preloadedNextUri;
      this.preloadedNextPlayer = null;
      this.preloadedNextUri = null;
    } else if (this.audioQueue.length > 0) {
      segmentUri = this.audioQueue.shift()!;
    }

    if (!segmentUri && !playerToPlay) {
      if (this.isTurnComplete) {
        this.finishTurnPlayback();
      } else {
        this.isPlayingQueue = false;
        console.log('[Mobile Audio Stream]: Queue emptied mid-stream, awaiting next audio chunk...');
      }
      return;
    }

    this.currentSegmentUri = segmentUri || '';
    this.currentSegmentRetries = 0;
    this.playSegmentWithRetry(this.currentSegmentUri, playerToPlay, isPreloaded);
  }

  private playSegmentWithRetry(segmentUri: string, preloadedPlayer?: any, isPreloaded = false) {
    if (!this.isSessionActive) {
      this.safeRemovePlayer(preloadedPlayer);
      return;
    }

    if (this.segmentStartTimer) {
      clearTimeout(this.segmentStartTimer);
      this.segmentStartTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const turnId = this.currentTurnId;
    this.playbackGeneration++;
    const gen = this.playbackGeneration;
    this.currentSegmentStartedPlaying = false;
    this.isPlayingQueue = true;
    this.callbacks?.onStateChange?.('speaking');

    let playerToPlay: any = preloadedPlayer || null;
    if (!playerToPlay) {
      try {
        playerToPlay = createAudioPlayer({ uri: segmentUri });
        this.configurePlayer(playerToPlay);
      } catch (err) {
        console.error('[Mobile Playback Error]: Exception creating audio player:', err);
        this.scheduleRetryOrSkip(segmentUri, turnId);
        return;
      }
    }

    if (!this.hasLoggedPlaybackStart) {
      this.hasLoggedPlaybackStart = true;
      const playbackStartTime = Date.now();
      const timeToFirstAudio = this.promptSentTime > 0 ? playbackStartTime - this.promptSentTime : 0;
      console.log(`[Mobile Audio] Playback started: +${timeToFirstAudio} ms after prompt sent`);
      console.log(`[Mobile Audio] Time to first audio: ${timeToFirstAudio} ms`);
    }

    const previousPlayer = this.activePlayer;
    this.activePlayer = playerToPlay;

    const diagSeg = diagNextSegmentId();
    diagLog(`seg#${diagSeg} created preloaded=${isPreloaded} queueLeft=${this.audioQueue.length}`, diagSnapshot(playerToPlay));

    playerToPlay.addListener('playbackStatusUpdate', (status: any) => {
      if (
        gen !== this.playbackGeneration ||
        turnId !== this.currentTurnId ||
        !this.isSessionActive ||
        this.activePlayer !== playerToPlay
      ) {
        return;
      }

      if (DIAG_AUDIO) {
        try {
          diagLog(`seg#${diagSeg} status`, JSON.stringify(status));
        } catch { }
      }

      if (status?.error) {
        console.warn(`[Mobile Audio Error] seg#${diagSeg}:`, status.error);
        this.handleActivePlayerFailure(playerToPlay, segmentUri, turnId, gen);
        return;
      }

      if (status?.didJustFinish) {
        this.lastSegmentFinishTime = Date.now();
        this.playbackGeneration++;
        if (this.segmentStartTimer) {
          clearTimeout(this.segmentStartTimer);
          this.segmentStartTimer = null;
        }
        if (this.turnFinishWatchdogTimer) {
          clearTimeout(this.turnFinishWatchdogTimer);
          this.turnFinishWatchdogTimer = null;
        }
        const finishedPlayer = playerToPlay;
        if (this.activePlayer === finishedPlayer) {
          this.activePlayer = null;
        }
        this.currentSegmentUri = null;
        this.currentSegmentRetries = 0;
        this.currentSegmentStartedPlaying = false;

        // Seamless Handoff: Start playing the next segment immediately
        this.playNextAudioSegment();

        // Asynchronously cleanup native player after next segment has started
        setTimeout(() => {
          this.safeRemovePlayer(finishedPlayer);
        }, 50);
        return;
      }

      if (status?.playing) {
        if (this.turnFinishWatchdogTimer) {
          clearTimeout(this.turnFinishWatchdogTimer);
          this.turnFinishWatchdogTimer = null;
        }
        if (this.segmentStartTimer) {
          clearTimeout(this.segmentStartTimer);
          this.segmentStartTimer = null;
        }
        if (!this.currentSegmentStartedPlaying) {
          this.currentSegmentStartedPlaying = true;
          this.preloadNextSegment();
        }
      } else if (this.isTurnComplete && !this.currentSegmentStartedPlaying) {
        this.armTurnFinishWatchdog();
      }
    });

    try {
      playerToPlay.play();
    } catch (err) {
      console.warn(`[Mobile Audio Error] seg#${diagSeg} play() threw:`, err);
      this.handleActivePlayerFailure(playerToPlay, segmentUri, turnId, gen);
      return;
    }

    if (DIAG_AUDIO) {
      diagLog(`seg#${diagSeg} play() called`, diagSnapshot(playerToPlay));
      setTimeout(() => {
        if (gen === this.playbackGeneration && this.isSessionActive) {
          diagLog(`seg#${diagSeg} +400ms after play()`, diagSnapshot(playerToPlay));
        }
      }, 400);
      setTimeout(() => {
        if (gen === this.playbackGeneration && this.isSessionActive) {
          diagLog(`seg#${diagSeg} +1500ms after play()`, diagSnapshot(playerToPlay));
        }
      }, 1500);
    }

    // Stall guard: if player still hasn't started playing after ~1.5s, remove and recreate (up to 2 retries)
    this.segmentStartTimer = setTimeout(() => {
      this.segmentStartTimer = null;
      if (
        gen !== this.playbackGeneration ||
        turnId !== this.currentTurnId ||
        !this.isSessionActive ||
        this.activePlayer !== playerToPlay ||
        this.currentSegmentStartedPlaying
      ) {
        return;
      }
      if (playerToPlay?.playing === true) {
        this.currentSegmentStartedPlaying = true;
        if (this.turnFinishWatchdogTimer) {
          clearTimeout(this.turnFinishWatchdogTimer);
          this.turnFinishWatchdogTimer = null;
        }
        this.preloadNextSegment();
        return;
      }
      console.warn(`[Mobile Audio Stall] seg#${diagSeg} not playing after ${this.segmentStartStallMs}ms -> retrying.`);
      this.handleActivePlayerFailure(playerToPlay, segmentUri, turnId, gen);
    }, this.segmentStartStallMs);

    if (this.isTurnComplete && !this.currentSegmentStartedPlaying) {
      this.armTurnFinishWatchdog();
    }

    // Clean up previous player asynchronously after new player has started
    if (previousPlayer && previousPlayer !== playerToPlay) {
      setTimeout(() => {
        this.safeRemovePlayer(previousPlayer);
      }, 50);
    }
  }

  async end() {
    console.log('[Mobile Session End Call]: User manually ending voice session...');
    this.isSessionActive = false;
    this.pendingSpeechRestart = false;
    this.clearSpeechSubscriptions();
    this.stopAudioPlayback();
    if (this.ws) {
      this.ws.close();
    }
  }
}
