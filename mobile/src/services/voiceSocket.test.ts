declare const require: any;

type ListenerFn = (status: any) => void;

type MockPlayer = {
  id: number;
  uri: string;
  volume: number;
  playbackRate: number;
  playing: boolean;
  isLoaded: boolean;
  playCalls: number;
  pauseCalls: number;
  replaceCalls: number;
  removeCalls: number;
  releaseCalls: number;
  listeners: ListenerFn[];
  play: () => void;
  pause: () => void;
  replace: (source: { uri: string }) => void;
  remove: () => void;
  release: () => void;
  addListener: (event: string, cb: ListenerFn) => { remove: () => void };
  emitStatus: (status: any) => void;
};

type MockWs = {
  readyState: number;
  sent: string[];
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: any) => void) | null;
  send: (payload: string) => void;
  close: () => void;
};

const createdPlayers: MockPlayer[] = [];
const speechStarts: number[] = [];
const speechStops: number[] = [];
let nextPlayerId = 1;
let lastSocket: MockWs | null = null;

function createMockPlayer(opts: { uri: string }): MockPlayer {
  const player: MockPlayer = {
    id: nextPlayerId++,
    uri: opts.uri,
    volume: 1,
    playbackRate: 1,
    playing: false,
    isLoaded: false,
    playCalls: 0,
    pauseCalls: 0,
    replaceCalls: 0,
    removeCalls: 0,
    releaseCalls: 0,
    listeners: [],
    play() {
      this.playCalls += 1;
    },
    pause() {
      this.pauseCalls += 1;
      this.playing = false;
    },
    replace(source: { uri: string }) {
      this.replaceCalls += 1;
      this.uri = source.uri;
      this.playing = false;
      this.isLoaded = false;
    },
    remove() {
      this.removeCalls += 1;
      this.playing = false;
    },
    release() {
      this.releaseCalls += 1;
      this.playing = false;
    },
    addListener(event: string, cb: ListenerFn) {
      if (event === 'playbackStatusUpdate') {
        this.listeners.push(cb);
      }
      return {
        remove: () => {
          this.listeners = this.listeners.filter((fn) => fn !== cb);
        },
      };
    },
    emitStatus(status: any) {
      if (typeof status.playing === 'boolean') this.playing = status.playing;
      if (typeof status.isLoaded === 'boolean') this.isLoaded = status.isLoaded;
      for (const fn of [...this.listeners]) {
        fn(status);
      }
    },
  };
  createdPlayers.push(player);
  return player;
}

// Intercept React Native / Expo native module imports when running under Node
const Module = require('module');
const origLoad = Module._load;
Module._load = function patchedLoad(request: string, parent: any, isMain: boolean) {
  if (request === 'expo-audio') {
    return {
      createAudioPlayer: (opts: { uri: string }) => createMockPlayer(opts),
      setAudioModeAsync: async () => {},
    };
  }
  if (request === 'expo-speech-recognition') {
    return {
      ExpoSpeechRecognitionModule: {
        requestPermissionsAsync: async () => ({ granted: true }),
        addListener: () => ({ remove: () => {} }),
        start: () => {
          speechStarts.push(Date.now());
        },
        stop: () => {
          speechStops.push(Date.now());
        },
      },
    };
  }
  if (request === './api') {
    return {
      getValidToken: async () => 'test-jwt-token',
    };
  }
  if (request === './config') {
    return {
      getWsUrl: () => 'wss://example.test',
    };
  }
  return origLoad.apply(this, arguments);
};

class MockWebSocket {
  static OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;

  constructor(_url: string) {
    lastSocket = this;
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

(globalThis as any).WebSocket = MockWebSocket;
if (typeof (globalThis as any).btoa !== 'function') {
  (globalThis as any).btoa = (str: string) => {
    const g: any = globalThis;
    return g.Buffer.from(str, 'binary').toString('base64');
  };
}
if (typeof (globalThis as any).atob !== 'function') {
  (globalThis as any).atob = (b64: string) => {
    const g: any = globalThis;
    return g.Buffer.from(b64, 'base64').toString('binary');
  };
}

const { VoiceSession } = require('./voiceSocket');

function assert(cond: boolean, message: string) {
  if (!cond) {
    throw new Error(`FAIL: ${message}`);
  }
  console.log(`PASS: ${message}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 400): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return;
    await sleep(10);
  }
}

function resetHarness() {
  createdPlayers.length = 0;
  speechStarts.length = 0;
  speechStops.length = 0;
  nextPlayerId = 1;
  lastSocket = null;
}

function pushAudioChunk(byteLen: number, fillChar = 'A') {
  const g: any = globalThis;
  const pcm = fillChar.repeat(byteLen);
  const b64 = g.Buffer.from(pcm, 'binary').toString('base64');
  lastSocket!.onmessage?.({
    data: JSON.stringify({ type: 'audio', data: b64, turnId: 0 }),
  });
}

function pushTurnComplete() {
  lastSocket!.onmessage?.({
    data: JSON.stringify({ type: 'turn_complete', turnId: 0 }),
  });
}

async function testSinglePlayerReuseErrorRetryAndRelease() {
  resetHarness();
  const states: string[] = [];
  const session = new VoiceSession({
    segmentStartStallMs: 80,
    retryDelayMs: 15,
    turnFinishWatchdogMs: 200,
  });

  await session.start(
    {
      onReady: () => {},
      onCapReached: () => {},
      onError: () => {},
      onClose: () => {},
      onStateChange: (s: string) => states.push(s),
    },
    'student-1'
  );

  // Chunk 1 starts seg 1 ('A'), Chunk 2 queues seg 2 ('B')
  pushAudioChunk(14400, 'A');
  pushAudioChunk(57600, 'B');

  assert(
    createdPlayers.length === 1,
    'Test 1: Creates only 1 AudioPlayer (no concurrent preload player)'
  );
  const p1 = createdPlayers[0];
  assert(p1.playCalls === 1, 'Test 1: seg 1 play() called once');

  // Player 1 fails with MediaCodecAudioRenderer error -> must call BOTH remove() and release()
  p1.emitStatus({ playing: false, isLoaded: false, error: 'MediaCodecAudioRenderer error' });
  assert(
    p1.removeCalls === 1 && p1.releaseCalls === 1,
    'Test 1: Failed player 1 calls remove() and release() immediately'
  );

  await waitFor(() => createdPlayers.length >= 2);
  assert(createdPlayers.length === 2, 'Test 1: Retry creates replacement player for seg 1');
  const p2 = createdPlayers[1];
  assert(p2.uri === p1.uri && p2.playCalls === 1, 'Test 1: Retried player uses same seg 1 URI');

  // Player 2 plays and finishes seg 1 -> must REUSE p2 via replace() for seg 2 (NO 3rd AudioPlayer!)
  p2.emitStatus({ playing: true, isLoaded: true, error: null });
  p2.emitStatus({ didJustFinish: true });

  assert(
    createdPlayers.length === 2 && p2.replaceCalls === 1,
    'Test 1: Seg 2 reuses single AudioPlayer via replace() without allocating another AudioTrack'
  );
  assert(p2.uri !== p1.uri && p2.playCalls === 2, 'Test 1: Reused player updated URI and called play() for seg 2');

  pushTurnComplete();
  p2.emitStatus({ playing: true, isLoaded: true });
  p2.emitStatus({ didJustFinish: true });

  await sleep(20);
  assert(states[states.length - 1] === 'listening', 'Test 1: Turn ends cleanly in listening state');
  await session.end();
  assert(p2.removeCalls === 1 && p2.releaseCalls === 1, 'Test 1: end() removes and releases pooled player');
}

async function testExhaustedRetriesSkipSegmentAndPlayNext() {
  resetHarness();
  const session = new VoiceSession({
    segmentStartStallMs: 30,
    retryDelayMs: 10,
    turnFinishWatchdogMs: 250,
  });

  await session.start({
    onReady: () => {},
    onCapReached: () => {},
    onError: () => {},
    onClose: () => {},
  });

  // Chunk 1 starts seg 1 ('A'), Chunk 2 queues seg 2 ('B')
  pushAudioChunk(14400, 'A');
  pushAudioChunk(57600, 'B');
  assert(createdPlayers.length === 1, 'Test 2: Starts with seg 1 player');
  const seg1Uri = createdPlayers[0].uri;

  // Fail initial attempt via error, retry 1 via 30ms stall timeout, retry 2 via error -> skip!
  createdPlayers[0].emitStatus({ playing: false, error: 'AudioTrack init error -12' });
  await waitFor(() => createdPlayers.length >= 2);
  assert(createdPlayers.length === 2 && createdPlayers[1].uri === seg1Uri, 'Test 2: Retry 1 created');

  // Let retry 1 stall for >30ms without playing:true -> triggers retry 2
  await waitFor(() => createdPlayers.length >= 3);
  assert(createdPlayers.length === 3 && createdPlayers[2].uri === seg1Uri, 'Test 2: Stall triggered retry 2');

  // Fail retry 2 via error -> must skip seg 1 and immediately create/play seg 2!
  createdPlayers[2].emitStatus({ playing: false, error: 'AudioTrack init error -12' });
  assert(createdPlayers[2].releaseCalls === 1, 'Test 2: Released failing player on retry 2');
  assert(createdPlayers.length === 4, 'Test 2: Skipped seg 1 after 2 retries and moved to seg 2');
  const seg2Player = createdPlayers[3];
  assert(seg2Player.uri !== seg1Uri && seg2Player.playCalls === 1, 'Test 2: Seg 2 plays normally');

  await session.end();
}

async function testWatchdogConservativeAndRestartsMicAfterTurnComplete() {
  resetHarness();
  const states: string[] = [];
  const session = new VoiceSession({
    segmentStartStallMs: 500,
    retryDelayMs: 10,
    turnFinishWatchdogMs: 70,
  });

  await session.start({
    onReady: () => {},
    onCapReached: () => {},
    onError: () => {},
    onClose: () => {},
    onStateChange: (s: string) => states.push(s),
  });

  const startsBeforeReply = speechStarts.length;

  // Send seg 1 WITHOUT turn_complete yet and wait LONGER than turnFinishWatchdogMs (70ms) -> MUST NOT fire!
  pushAudioChunk(14400, 'A');
  await sleep(100);
  assert(
    speechStarts.length === startsBeforeReply && states[states.length - 1] === 'speaking',
    'Test 3: Watchdog does NOT fire before server sends turn_complete'
  );

  // Now finish turn_complete while player stays stuck buffering -> watchdog fires after 70ms
  pushTurnComplete();
  await waitFor(() => states[states.length - 1] === 'listening', 500);

  assert(states[states.length - 1] === 'listening', 'Test 3: Watchdog transitioned stuck turn to listening');
  assert(createdPlayers[0].releaseCalls === 1, 'Test 3: Watchdog released stuck player');
  await waitFor(() => speechStarts.length > startsBeforeReply, 600);
  assert(
    speechStarts.length > startsBeforeReply,
    'Test 3: Watchdog restarted microphone after turn_complete stall'
  );
  await session.end();
}

async function testInterruptCancelsRetriesAndWatchdog() {
  resetHarness();
  const states: string[] = [];
  const session = new VoiceSession({
    segmentStartStallMs: 50,
    retryDelayMs: 30,
    turnFinishWatchdogMs: 60,
  });

  await session.start({
    onReady: () => {},
    onCapReached: () => {},
    onError: () => {},
    onClose: () => {},
    onStateChange: (s: string) => states.push(s),
  });

  pushAudioChunk(14400, 'A');
  pushAudioChunk(57600, 'B');
  pushTurnComplete();

  const p1 = createdPlayers[0];
  // Trigger error (arms 30ms retryTimer + 60ms watchdog)
  p1.emitStatus({ playing: false, error: 'MediaCodecAudioRenderer error' });

  const playerCountAtInterrupt = createdPlayers.length;
  // Interrupt immediately before retryTimer or watchdog fires
  session.interrupt();
  assert(states[states.length - 1] === 'listening', 'Test 4: interrupt() immediately sets listening state');

  await sleep(140);
  assert(
    createdPlayers.length === playerCountAtInterrupt,
    'Test 4: interrupt() cancelled pending retry and watchdog (0 new players created)'
  );
  assert(p1.playCalls === 1, 'Test 4: No duplicate play() calls after interrupt');
  await session.end();
}

async function runAll() {
  await testSinglePlayerReuseErrorRetryAndRelease();
  await testExhaustedRetriesSkipSegmentAndPlayNext();
  await testWatchdogConservativeAndRestartsMicAfterTurnComplete();
  await testInterruptCancelsRetriesAndWatchdog();
  console.log('ALL 4 VOICE AUDIO REGRESSION TESTS PASSED');
}

runAll().catch((err) => {
  console.error(err);
  const g: any = globalThis;
  g.process.exit(1);
});
