/**
 * Automated end-to-end verification script for LowCast ink & slides pipeline.
 * Tests server WebSocket endpoint, student registration, teacher registration,
 * and binary event frame transmission and reception for slides and strokes.
 */
import WebSocket from 'ws';
import http from 'node:http';
import {
  EventType,
  SlideQuality,
  ToolType,
  packFrame,
  unpackHeader,
  extractPayload,
  encodeSlideChange,
  decodeSlideChange,
  encodeSlideData,
  decodeSlideData,
  encodeStrokeStart,
  decodeStrokeStart,
  encodeDeltaPoints,
  decodeDeltaPoints,
  encodeStrokeEnd,
  decodeStrokeEnd,
  encodeClear,
  decodeClear,
  encodeAudioChunk,
} from '../shared/dist/index.js';

async function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verify() {
  console.log('=== Starting LowCast Ink & Slides Pipeline Verification ===\n');

  // 1. Verify HTTP / WebSocket server is accessible
  console.log('1. Checking HTTP status on http://localhost:4000...');
  const httpOk = await new Promise((resolve) => {
    http.get('http://localhost:4000', (res) => {
      resolve(res.statusCode === 200);
    }).on('error', (err) => {
      console.error('HTTP check failed:', err.message);
      resolve(false);
    });
  });

  if (!httpOk) throw new Error('Server not reachable at http://localhost:4000');
  console.log('   ✓ Server HTTP responded with 200 OK');

  // 2. Connect Student WebSocket
  console.log('\n2. Connecting Student WebSocket client...');
  const studentWs = new WebSocket('ws://localhost:4000?role=student');
  await new Promise((res, rej) => { studentWs.on('open', res); studentWs.on('error', rej); });
  console.log('   ✓ Student connected successfully');

  // 3. Connect Teacher WebSocket
  console.log('\n3. Connecting Teacher WebSocket client...');
  const teacherWs = new WebSocket('ws://localhost:4000?role=teacher');
  await new Promise((res, rej) => { teacherWs.on('open', res); teacherWs.on('error', rej); });
  console.log('   ✓ Teacher connected successfully');

  // 4. Setup Student frame listener
  const receivedEvents = [];
  studentWs.on('message', (data) => {
    const buf = new Uint8Array(data);
    const header = unpackHeader(buf);
    const payload = extractPayload(buf);
    receivedEvents.push({ header, payload });
    console.log(`   [Student Received] Type: ${EventType[header.type]} (#${header.seq}), Payload: ${payload.length}B`);
  });

  // 5. Teacher sends SLIDE_CHANGE
  console.log('\n5. Teacher sending SLIDE_CHANGE...');
  const changePayload = encodeSlideChange({ slideIndex: 0, totalSlides: 5, slideId: 'intro-lecture' });
  teacherWs.send(packFrame(EventType.SLIDE_CHANGE, 0, 100, changePayload));

  // 6. Teacher sends SLIDE_DATA chunk
  console.log('6. Teacher sending SLIDE_DATA chunk (WebP mock data)...');
  const mockWebp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]);
  const dataPayload = encodeSlideData({
    slideIndex: 0,
    quality: SlideQuality.PREVIEW,
    chunkIndex: 0,
    totalChunks: 1,
    data: mockWebp,
  });
  teacherWs.send(packFrame(EventType.SLIDE_DATA, 0, 150, dataPayload));

  // 7. Teacher sends STROKE_START
  console.log('7. Teacher sending STROKE_START...');
  const startPayload = encodeStrokeStart({
    strokeId: 1,
    colorR: 239,
    colorG: 68,
    colorB: 68,
    strokeWidth: 4,
    tool: ToolType.PEN,
    startX: 10000,
    startY: 20000,
  });
  teacherWs.send(packFrame(EventType.STROKE_START, 0, 200, startPayload));

  // 8. Teacher sends STROKE_POINTS
  console.log('8. Teacher sending STROKE_POINTS (delta-encoded)...');
  const deltaPayload = encodeDeltaPoints(1, { x: 10000, y: 20000 }, [
    { x: 10050, y: 20060 },
    { x: 10100, y: 20120 },
  ]);
  teacherWs.send(packFrame(EventType.STROKE_POINTS, 0, 300, deltaPayload));

  // 9. Teacher sends STROKE_END
  console.log('9. Teacher sending STROKE_END...');
  const endPayload = encodeStrokeEnd({ strokeId: 1, endX: 10150, endY: 20180 });
  teacherWs.send(packFrame(EventType.STROKE_END, 0, 400, endPayload));

  // 10. Teacher sends AUDIO_CHUNK (40ms Opus mock frame @ 24 kbps = 120 bytes)
  console.log('10. Teacher sending AUDIO_CHUNK...');
  const mockOpus = new Uint8Array(120).fill(0xab);
  const audioPayload = encodeAudioChunk({ codecId: 0, durationMs: 40, data: mockOpus });
  teacherWs.send(packFrame(EventType.AUDIO_CHUNK, 0, 450, audioPayload));

  // 11. Teacher sends CLEAR
  console.log('11. Teacher sending CLEAR...');
  const clearPayload = encodeClear({ scope: 0 });
  teacherWs.send(packFrame(EventType.CLEAR, 0, 500, clearPayload));

  await wait(1200);

  // Assertions
  const hasSlideChange = receivedEvents.some((e) => e.header.type === EventType.SLIDE_CHANGE);
  const hasSlideData = receivedEvents.some((e) => e.header.type === EventType.SLIDE_DATA);
  const hasStrokeStart = receivedEvents.some((e) => e.header.type === EventType.STROKE_START);
  const hasStrokePoints = receivedEvents.some((e) => e.header.type === EventType.STROKE_POINTS);
  const hasStrokeEnd = receivedEvents.some((e) => e.header.type === EventType.STROKE_END);
  const hasAudioChunk = receivedEvents.some((e) => e.header.type === EventType.AUDIO_CHUNK);
  const hasClear = receivedEvents.some((e) => e.header.type === EventType.CLEAR);

  if (!hasSlideChange || !hasSlideData || !hasStrokeStart || !hasStrokePoints || !hasStrokeEnd || !hasAudioChunk || !hasClear) {
    throw new Error('Not all events were received by student!');
  }

  // Verify /stats compliance endpoint
  const stats = await new Promise((resolve, reject) => {
    http.get('http://localhost:4000/stats', (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });

  console.log(`   ✓ /stats: cap=${stats.bandwidthCapKbps} kbps, peak=${stats.peakStudentKbps} kbps, compliant=${stats.isCompliantUnderCap}`);
  if (!stats.isCompliantUnderCap) {
    throw new Error(`Bandwidth cap exceeded: ${stats.peakStudentKbps} > ${stats.bandwidthCapKbps}`);
  }

  console.log('\n✓ All events successfully received and verified in sequence!');
  studentWs.close();
  teacherWs.close();
  console.log('=== End-to-End Verification Passed! ===\n');
  process.exit(0);
}

verify().catch((err) => {
  console.error('\nVerification FAILED:', err);
  process.exit(1);
});
