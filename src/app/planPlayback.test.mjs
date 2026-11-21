import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PLAN_PLAYBACK as t, planPlaybackFrame as frame} from './planPlayback.js';
const points=[{latitude:20,longitude:179},{latitude:30,longitude:-179}];
test('close, hold, pull back, then ten-second straight leg; visit final stop',()=>{
 assert.equal(frame(points,0).height,t.wideHeight);
 assert.equal(frame(points,3000).height,t.closeHeight);
 assert.equal(frame(points,5999).phase,'hold');
 assert.equal(frame(points,7500).phase,'pullBack');
 assert.equal(frame(points,9000).height,t.wideHeight);
 assert.equal(frame(points,14000).latitude,25);
 assert.equal(frame(points,14000).longitude,180);
 assert.equal(frame(points,19000).latitude,30);
 assert.equal(frame(points,22000).phase,'hold');
 assert.equal(frame(points,28000).done,true);
});

test('first RAF timestamp before start stays at the first stop',()=>assert.deepEqual(frame(points,-1),frame(points,0)));
