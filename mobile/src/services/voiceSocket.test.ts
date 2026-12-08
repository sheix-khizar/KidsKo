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
  removeCalls: number;
  listeners: ListenerFn[];
  play: () => void;
  remove: () => void;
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
    removeCalls: 0,
    listeners: [],
    play() {
      this.playCalls += 1;
    },
    remove() {
      this.removeCalls += 1;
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

async function testErrorStatusRetriesAndPreloadsOnlyWhenPlaying() {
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

  // Chunk 1 starts playback (14400 bytes), Chunk 2 queues 1 distinct segment (57600 bytes)
  pushAudioChunk(14400, 'A');
  pushAudioChunk(57600, 'B');

  assert(
    createdPlayers.length === 1,
    'Test 1: Does NOT preload seg 2 before seg 1 starts playing (only 1 player created)'
  );
  const p1 = createdPlayers[0];
  assert(p1.playCalls === 1, 'Test 1: seg 1 play() called once');

  // Player 1 fails with MediaCodecAudioRenderer error
  p1.emitStatus({ playing: false, isLoaded: false, error: 'MediaCodecAudioRenderer error' });
  assert(p1.removeCalls === 1, 'Test 1: Failed player 1 is removed immediately');

  await waitFor(() => createdPlayers.length >= 2);
  assert(createdPlayers.length === 2, 'Test 1: Retry creates a replacement player for seg 1');
  const p2 = createdPlayers[1];
  assert(p2.uri === p1.uri && p2.playCalls === 1, 'Test 1: Retried player uses same seg 1 URI');
  assert(
    createdPlayers.length === 2,
    'Test 1: Still does not preload seg 2 until retried player confirms playing'
  );

  // Player 2 starts playing -> NOW seg 2 must be preloaded
  p2.emitStatus({ playing: true, isLoaded: true, error: null });
  assert(createdPlayers.length === 3, 'Test 1: Preloads seg 2 once current player is playing');
  const p3 = createdPlayers[2];
  assert(p3.uri !== p1.uri && p3.playCalls === 0, 'Test 1: Preloaded seg 2 does not play prematurely');

  // Finish seg 1 and seg 2 cleanly
  p2.emitStatus({ didJustFinish: true });
  assert(p3.playCalls === 1, 'Test 1: Preloaded seg 2 plays immediately on didJustFinish');
  pushTurnComplete();
  p3.emitStatus({ playing: true, isLoaded: true });
  p3.emitStatus({ didJustFinish: true });

  await sleep(20);
  assert(states[states.length - 1] === 'listening', 'Test 1: Turn ends cleanly in listening state');
  await session.end();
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
  await testErrorStatusRetriesAndPreloadsOnlyWhenPlaying();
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
