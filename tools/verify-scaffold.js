/**
 * Automated end-to-end verification script for LowCast scaffold.
 * Tests server WebSocket endpoint, student registration, teacher registration,
 * and binary event frame transmission and reception.
 */
import WebSocket from 'ws';
import http from 'node:http';

async function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verify() {
  console.log('=== Starting LowCast Scaffold Verification ===\n');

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

  if (!httpOk) {
    throw new Error('Server not reachable at http://localhost:4000');
  }
  console.log('   ✓ Server HTTP responded with 200 OK');

  // 2. Connect Student WebSocket
  console.log('\n2. Connecting Student WebSocket client...');
  const studentWs = new WebSocket('ws://localhost:4000?role=student');
  await new Promise((resolve, reject) => {
    studentWs.on('open', resolve);
    studentWs.on('error', reject);
  });
  console.log('   ✓ Student connected successfully');

  // 3. Connect Teacher WebSocket
  console.log('\n3. Connecting Teacher WebSocket client...');
  const teacherWs = new WebSocket('ws://localhost:4000?role=teacher');
  await new Promise((resolve, reject) => {
    teacherWs.on('open', resolve);
    teacherWs.on('error', reject);
  });
  console.log('   ✓ Teacher connected successfully');

  // 4. Setup Student frame listener
  const receivedEvents = [];
  studentWs.on('message', (data) => {
    const buf = new Uint8Array(data);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const type = view.getUint8(0);
    const seq = view.getUint32(1, false);
    const timestamp = view.getUint32(5, false);
    const payload = buf.subarray(9);

    receivedEvents.push({ type, seq, timestamp, payloadLength: payload.length });
    console.log(`   [Student Received] Event Type: 0x${type.toString(16).padStart(2, '0')}, Seq: #${seq}, Timestamp: ${timestamp}ms, Payload: ${payload.length} bytes`);
  });

  // 5. Send Test Event from Teacher: SLIDE_CHANGE (0x01)
  console.log('\n5. Teacher sending binary SLIDE_CHANGE event...');
  const slideTitle = Buffer.from('Slide 1: Distributed Systems Intro');
  const payload = Buffer.alloc(5 + slideTitle.length);
  payload.writeUInt16BE(0, 0); // slideIndex = 0
  payload.writeUInt16BE(10, 2); // totalSlides = 10
  payload.writeUInt8(slideTitle.length, 4);
  slideTitle.copy(payload, 5);

  // 9-byte header + payload
  const frame = Buffer.alloc(9 + payload.length);
  frame.writeUInt8(0x01, 0); // Type: SLIDE_CHANGE
  frame.writeUInt32BE(0, 1);  // Initial seq (will be stamped by server)
  frame.writeUInt32BE(1250, 5); // Teacher timestamp = 1250 ms
  payload.copy(frame, 9);

  teacherWs.send(frame);
  console.log(`   ✓ Teacher dispatched ${frame.length} byte binary frame`);

  // Wait for propagation
  await wait(500);

  // 6. Verify student received the test event
  const slideEvent = receivedEvents.find((e) => e.type === 0x01);
  if (!slideEvent) {
    throw new Error('Student did not receive SLIDE_CHANGE event!');
  }
  console.log(`\n6. Verification SUCCESS: Student received SLIDE_CHANGE with assigned seq #${slideEvent.seq}!`);

  studentWs.close();
  teacherWs.close();
  console.log('\n=== All Scaffold Verification Tests Passed! ===\n');
  process.exit(0);
}

verify().catch((err) => {
  console.error('\nVerification FAILED:', err);
  process.exit(1);
});
