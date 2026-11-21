/**
 * Embed mode and views in the running app.
 *
 * With `?embed=1` the app shows only the globe: clean view, with the HUD,
 * welcome and setup prompts hidden. A page that frames it changes what it
 * shows by posting `{ type: 'gev:view', id, view }`; the app applies the view
 * through its own actions and answers `{ type: 'gev:view-applied', id, ok,
 * steps }`. It announces `{ type: 'gev:ready' }` once it can take views.
 *
 * Annotations in a share link are drawn once the link has been restored,
 * embedded or not.
 */

import * as Cesium from 'cesium';
import { announceNavigationAuthority } from '../navigationPolicy.js';
import { annotationsFromParams, createView } from '../view/index.js';

const EMBED_VIEW_MESSAGE = 'gev:view';
const EMBED_APPLIED_MESSAGE = 'gev:view-applied';
const EMBED_READY_MESSAGE = 'gev:ready';

const FOLLOW_LAYERS = {
  aircraft: 'flights',
  military_aircraft: 'military',
  satellite: 'satellites',
};
const FOLLOW_ATTEMPTS = 20;
const FOLLOW_RETRY_MS = 1000;
const FLIGHT_SECONDS = 2;

/**
 * Whether this page shows the app embedded: `?embed=1` when another page
 * frames it, or inline when a panel page loads the app into itself and sets
 * `globalThis.GEV_EMBED_INLINE` first.
 */
export function isEmbedded(location = globalThis.location) {
  return (
    isEmbeddedInline() ||
    new URLSearchParams(location?.search || '').get('embed') === '1'
  );
}

/** Whether a panel page loaded the app into itself. */
export function isEmbeddedInline() {
  return globalThis.GEV_EMBED_INLINE === true;
}

/**
 * `doc`'s visibility for work that pauses in a hidden page. A panel's host
 * may report it hidden while it is on screen (see keepPanelRendering), so an
 * inline panel always reads as visible.
 */
export function panelAwareVisibility(doc = globalThis.document) {
  const hidden = () =>
    (doc.hidden === true || doc.visibilityState === 'hidden') &&
    !isEmbeddedInline();
  return {
    get hidden() {
      return hidden();
    },
    get visibilityState() {
      return hidden() ? 'hidden' : 'visible';
    },
    addEventListener: (type, listener) => doc.addEventListener(type, listener),
    removeEventListener: (type, listener) =>
      doc.removeEventListener(type, listener),
  };
}

// A panel keeps drawing at about this rate when its host stops animation
// frames; see keepPanelRendering.
const PANEL_FRAME_MS = 33;
const MISSED_FRAMES_MS = 250;

/** A render error's details, including the plain objects workers report. */
function describeError(error) {
  if (error instanceof Error)
    return `${error.name}: ${error.message}\n${error.stack}`;
  try {
    return JSON.stringify(error, Object.getOwnPropertyNames(error ?? {}));
  } catch {
    return String(error);
  }
}

/**
 * Keep the globe drawing in an inline panel. Some hosts report a panel on
 * screen as hidden, which stops the browser's animation frames and with them
 * Cesium's render loop; while frames stop arriving, draw from a timer.
 * Returns a function that stops it.
 */
export function keepPanelRendering(
  viewer,
  { windowRef = globalThis.window, now = () => performance.now() } = {},
) {
  let lastFrame = now();
  let frameRequest = null;
  const onFrame = () => {
    lastFrame = now();
    frameRequest = windowRef.requestAnimationFrame(onFrame);
  };
  frameRequest = windowRef.requestAnimationFrame(onFrame);
  // Cesium stops drawing after a render error, and so does the timer.
  // Report the error in full: workers report plain objects, which Cesium
  // prints as [object Object].
  let failed = false;
  const removeErrorListener = viewer.scene?.renderError?.addEventListener(
    (_scene, error) => {
      failed = true;
      console.error(
        "[God's Eye View panel] render error:",
        describeError(error),
      );
    },
  );
  const timer = windowRef.setInterval(() => {
    if (
      failed ||
      now() - lastFrame < MISSED_FRAMES_MS ||
      viewer.isDestroyed?.()
    )
      return;
    viewer.resize();
    viewer.render();
  }, PANEL_FRAME_MS);
  return () => {
    windowRef.clearInterval(timer);
    windowRef.cancelAnimationFrame(frameRequest);
    removeErrorListener?.();
  };
}

const delay = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/** Fly the camera to a view's camera and resolve when the flight ends. */
function flyTo(viewer, camera) {
  announceNavigationAuthority('embed-view');
  return new Promise((resolve) => {
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(
        camera.lon,
        camera.lat,
        camera.altitude_m,
      ),
      orientation: {
        heading: Cesium.Math.toRadians(camera.heading_deg),
        pitch: Cesium.Math.toRadians(camera.pitch_deg),
        roll: 0,
      },
      duration: FLIGHT_SECONDS,
      complete: () => resolve(true),
      cancel: () => resolve(false),
    });
  });
}

/**
 * Make the app show a view: style and map, exactly the view's layers,
 * annotations, the camera, and the followed entity. Each step runs through the
 * app's own actions (`run(name, args)`); a failed step is reported and the
 * rest still run. Resolves to the steps and whether each succeeded.
 */
export async function applyView(
  view,
  { viewer, dataManager, run, signal, immediateCamera = false, retryMs = FOLLOW_RETRY_MS },
) {
  const steps = [];
  const act = async (name, args) => {
    let result = null;
    try {
      result = await run(name, args);
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
    }
    steps.push({
      step: name,
      ok: result?.ok !== false,
      ...(result?.error ? { error: result.error } : {}),
    });
    return result;
  };
  if (view.style) await act('set_visual_style', { style: view.style });
  if (view.map) await act('set_map_stack', { stack: view.map });
  const wanted = new Set(view.layers);
  for (const layer of dataManager.getAll()) {
    if (layer.enabled && !wanted.has(layer.id))
      await act('set_layer_visibility', { layerId: layer.id, enabled: false });
  }
  for (const layerId of view.layers) {
    if (!dataManager.isEnabled(layerId))
      await act('set_layer_visibility', { layerId, enabled: true });
  }
  if (!view.follow) await act('stop_tracking', {});
  // Annotations go first: drawing them may frame the marks, and the view's
  // own camera should have the last word.
  await act('clear_annotations', {});
  if (view.annotations.length)
    await act('annotate_map', { annotations: [...view.annotations] });
  const cameraStep = async () => {
    if (immediateCamera && typeof viewer.camera.setView === 'function') {
      const {lat, lon, altitude_m, heading_deg, pitch_deg} = view.camera;
      viewer.camera.cancelFlight?.();
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(lon, lat, altitude_m),
        orientation: {heading: Cesium.Math.toRadians(heading_deg), pitch: Cesium.Math.toRadians(pitch_deg), roll: 0},
      });
      viewer.scene.requestRender();
      steps.push({step:'camera', ok:true});
    } else steps.push({ step: 'camera', ok: await flyTo(viewer, view.camera) });
  };
  if (!view.follow) {
    await cameraStep();
    return steps;
  }
  // A followed entity owns the camera, and a camera flight would end the
  // follow, so fly to the view only while the entity is not there yet. It
  // appears once its layer has data; retry until then.
  const layerId = FOLLOW_LAYERS[view.follow.kind];
  const follow = async () => {
    try {
      return (
        (await run('track_entity', { query: view.follow.id, layerId }))?.ok ===
        true
      );
    } catch {
      return false;
    }
  };
  let followed = await follow();
  if (!followed) {
    await cameraStep();
    for (let attempt = 1; attempt < FOLLOW_ATTEMPTS && !followed; attempt++) {
      if (signal?.aborted) break;
      await delay(retryMs, signal);
      followed = await follow();
    }
  }
  steps.push({ step: 'follow', ok: followed });
  if (followed && view.follow.cockpit)
    await act('control_cockpit', { action: 'enter', targetLayer: layerId });
  return steps;
}

/**
 * Install embed mode when the page asks for it, and draw any annotations the
 * opening link carries. Returns a function that removes the message handler.
 */
export function installViews({
  shell,
  viewer,
  dataManager,
  run,
  signal,
  location = globalThis.location,
  windowRef = globalThis.window,
}) {
  const ready = Promise.resolve(shell.initialRestorePromise).catch(() => {});
  const linked = annotationsFromParams(
    new URLSearchParams(String(location?.hash || '').replace(/^#/, '')),
  );
  if (linked.length)
    void ready.then(() => {
      if (!signal?.aborted) void run('annotate_map', { annotations: linked });
    });
  if (!isEmbedded(location)) return () => {};

  windowRef.document.body.classList.add('ui-embed');
  shell.setCleanView?.(true);
  const stopRendering = isEmbeddedInline()
    ? keepPanelRendering(viewer, { windowRef })
    : () => {};
  // A framing page talks to the app across frames; an inline panel shares
  // the page with it and talks through the page's own window.
  const opener = windowRef.parent === windowRef && windowRef.opener;
  const openerOrigin = new URLSearchParams(location?.search || '').get('openerOrigin');
  const allowedOpeners = (import.meta.env?.GEV_EMBED_FRAME_ANCESTORS || '').split(/\s+/);
  const canUseOpener = opener && openerOrigin && (allowedOpeners.includes(openerOrigin) ||
    allowedOpeners.includes('*') || allowedOpeners.includes("'self'") && openerOrigin === location?.origin);
  let loadingCover;
  if (canUseOpener && windowRef.document.createElement) {
    loadingCover = windowRef.document.createElement('div');
    loadingCover.setAttribute('role', 'status');
    loadingCover.textContent = 'Loading ' + (new URLSearchParams(location.search).get('mapArea') || 'trip') + ' map…';
    Object.assign(loadingCover.style, {position:'fixed', inset:'0', zIndex:'99999', background:'#06162b',
      color:'white', display:'grid', placeItems:'center'});
    windowRef.document.body.append(loadingCover);
  }
  const viewApplied = () => {
    loadingCover?.remove();
    if (typeof windowRef.dispatchEvent === 'function') windowRef.dispatchEvent(new Event('gev:embed-view-applied'));
  };
  const peer = isEmbeddedInline() ? windowRef : canUseOpener ? opener : windowRef.parent;
  // Answers go back only to the origin that asked. An inline panel posts to
  // its own window, and a sandboxed framing page has no origin to name.
  const post = (message, origin = canUseOpener ? openerOrigin : '*') => {
    if (peer && (peer !== windowRef || isEmbeddedInline()))
      peer.postMessage(message, origin);
  };
  // Views apply one at a time, in the order they arrive.
  let queue = ready;
  const replyReady = (origin) => post({
    type: EMBED_READY_MESSAGE,
    ...(viewer.scene?.canvas ? {canvasInitialized: true} : {}),
  }, origin);
  const actualCamera = () => {
    const position = viewer.camera?.positionCartographic;
    if (!position) return undefined;
    const deg = Cesium.Math.toDegrees;
    return { lat: deg(position.latitude), lon: deg(position.longitude), altitude_m: position.height,
      heading_deg: deg(viewer.camera.heading), pitch_deg: deg(viewer.camera.pitch) };
  };
  // Acknowledge the camera after a rendered frame. Background tabs may pause
  // Cesium, so bound the wait and still return the measured camera.
  const rendered = () => new Promise((resolve) => {
    if (!viewer.scene?.postRender) { resolve(); return; }
    const finish = () => { clearTimeout(timer); remove(); resolve(); };
    const remove = viewer.scene.postRender.addEventListener(finish);
    const timer = setTimeout(finish, 500);
    viewer.scene.requestRender();
  });
  const canvas = viewer.scene?.canvas;
  let interacted = false;
  let pins = [], appliedId = null;
  const pan = (event) => { if (event.buttons) interacted = true; };
  const zoomed = () => { interacted = true; };
  const keyboard = (event) => { if (/^(Arrow|[+\-])/u.test(event.key)) interacted = true; };
  const selectPin = (event) => {
    const rect = canvas.getBoundingClientRect();
    const at = new Cesium.Cartesian2(event.clientX - rect.left, event.clientY - rect.top);
    let nearest = 19, index = -1;
    pins.forEach((pin, candidate) => {
      if (pin.type !== 'pin') return;
      const world = Cesium.Cartesian3.fromDegrees(pin.longitude, pin.latitude);
      const point = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, world);
      if (!point) return;
      const distance = Cesium.Cartesian2.distance(at, point);
      if (distance < nearest) { nearest = distance; index = candidate; }
    });
    if (index >= 0) post({type:'gev:pin-selected', id:appliedId, index});
  };
  canvas?.addEventListener?.('pointermove', pan);
  canvas?.addEventListener?.('wheel', zoomed, {passive:true});
  canvas?.addEventListener?.('keydown', keyboard);
  canvas?.addEventListener?.('click', selectPin);
  const viewport = (userMoved = false) => {
    const box = viewer.camera?.computeViewRectangle?.();
    if (!box) {
      if (userMoved) post({type:'gev:viewport', interacted:true, actualCamera:actualCamera()});
      return;
    }
    const {west, east, north, south} = box;
    const deg = Cesium.Math.toDegrees;
    post({type:'gev:viewport', west:deg(west), east:deg(east), north:deg(north), south:deg(south), interacted: userMoved, actualCamera:actualCamera()});
  };
  const stopViewport = viewer.camera?.moveEnd?.addEventListener(() => { const moved = interacted; interacted = false; viewport(moved); });
  // Coordinate-only camera tour: linear legs, six seconds per leg, two-second stops.
  let tour = null, tourFrame = null;
  const stopTour = () => { tour = null; if (tourFrame !== null) cancelAnimationFrame(tourFrame); tourFrame = null; };
  signal?.addEventListener('abort', stopTour, {once:true});
  const tickTour = (now) => {
    if (!tour || tour.paused) return;
    const elapsed = tour.elapsed + now - tour.started;
    const leg = Math.floor(elapsed / 8000), fraction = Math.min(1, (elapsed % 8000) / 6000);
    const a = tour.points[Math.min(leg,tour.points.length-1)], b = tour.points[Math.min(leg+1,tour.points.length-1)];
    const longitudeDelta = ((b.longitude-a.longitude+540)%360)-180;
    viewer.camera.setView({destination:Cesium.Cartesian3.fromDegrees(a.longitude+longitudeDelta*fraction,a.latitude+(b.latitude-a.latitude)*fraction,1500),orientation:{heading:0,pitch:Cesium.Math.toRadians(-55),roll:0}});
    viewer.scene?.requestRender?.();
    if (leg >= tour.points.length-1) { stopTour(); return; }
    tourFrame = requestAnimationFrame(tickTour);
  };
  const onMessage = (event) => {
    if (event.source !== peer || canUseOpener && event.origin !== openerOrigin) return;
    if (event.data?.type === 'gev:hello') {
      void ready.then(() => { if (!signal?.aborted) replyReady(event.origin || '*'); });
      return;
    }
    if (event.data?.type === 'gev:camera') {
      post({type:'gev:camera', actualCamera:actualCamera()},event.origin || '*');
      return;
    }
    if (event.data?.type === 'gev:tilt') {
      if (['up','down'].includes(event.data.direction)) {
        stopTour();
        const camera=viewer.camera;
        camera.setView({orientation:{heading:camera.heading,pitch:Math.max(-Math.PI/2,Math.min(-0.1,camera.pitch+(event.data.direction==='up'?0.12:-0.12))),roll:camera.roll}});
        viewer.scene?.requestRender?.();
      }
      return;
    }
    if (event.data?.type === 'gev:play-route') {
      const {action,points}=event.data;
      if (action==='stop') stopTour();
      else if (action==='pause' && tour && !tour.paused) { tour.elapsed+=performance.now()-tour.started; tour.paused=true; cancelAnimationFrame(tourFrame); }
      else if (action==='play') {
        if (tour?.paused) { tour.paused=false; tour.started=performance.now(); tourFrame=requestAnimationFrame(tickTour); }
        else if (Array.isArray(points) && points.length>=2 && points.length<=500 && points.every(p=>Number.isFinite(p.latitude)&&Math.abs(p.latitude)<=90&&Number.isFinite(p.longitude)&&Math.abs(p.longitude)<=180)) {
          stopTour(); viewer.camera.cancelFlight?.(); tour={points,elapsed:0,started:performance.now(),paused:false}; tourFrame=requestAnimationFrame(tickTour);
        }
      }
      return;
    }
    if (event.data?.type === 'gev:zoom') {
      const camera = viewer.camera;
      const height = camera?.positionCartographic?.height;
      if (Number.isFinite(height) && ['in','out'].includes(event.data.direction)) {
        const distance = Math.max(1, Math.abs(height) * 0.35);
        if (event.data.direction === 'in') camera.zoomIn(distance);
        else camera.zoomOut(distance);
        viewer.scene?.requestRender?.();
        viewport(true);
      }
      return;
    }
    if (event.data?.type !== EMBED_VIEW_MESSAGE) return;
    stopTour();
    const { id = null } = event.data;
    const replyOrigin =
      isEmbeddedInline() || !event.origin || event.origin === 'null'
        ? '*'
        : event.origin;
    if (event.data.clear === true) {
      queue = queue.then(async () => {
        if (signal?.aborted) return;
        try {
          pins = [];
          appliedId = id;
          const result = await run('clear_annotations', {});
          if (result?.ok !== false) viewApplied();
          post({ type: EMBED_APPLIED_MESSAGE, id, steps: [{step: 'clear_annotations', ok: result?.ok !== false, error: result?.error}] }, replyOrigin);
        } catch (error) {
          post({ type: EMBED_APPLIED_MESSAGE, id, steps: [{step: 'clear_annotations', ok: false, error: String(error?.message || error)}] }, replyOrigin);
        }
      });
      return;
    }
    let view;
    try {
      view = createView(event.data.view);
    } catch (error) {
      post(
        {
          type: EMBED_APPLIED_MESSAGE,
          id,
          ok: false,
          error: error.message,
        },
        replyOrigin,
      );
      return;
    }
    queue = queue.then(async () => {
      if (signal?.aborted) return;
      let steps;
      try { steps = await applyView(view, {viewer, dataManager, run, signal, immediateCamera: true}); }
      catch (error) {
        post({type: EMBED_APPLIED_MESSAGE, id, ok:false, error: String(error?.message || error)}, replyOrigin);
        return;
      }
      pins = view.annotations;
      appliedId = id;
      await rendered();
      post(
        {
          type: EMBED_APPLIED_MESSAGE,
          id,
          actualCamera: actualCamera(),
          ok: steps.every((step) => step.ok),
          steps,
        },
        replyOrigin,
      );
      if (steps.every((step) => step.ok)) viewApplied();
      viewport();
    });
  };
  windowRef.addEventListener('message', onMessage);
  void ready.then(() => {
    if (!signal?.aborted) replyReady();
  });
  return () => {
    loadingCover?.remove();
    stopRendering();
    stopViewport?.();
    canvas?.removeEventListener?.('pointermove', pan);
    canvas?.removeEventListener?.('wheel', zoomed);
    canvas?.removeEventListener?.('keydown', keyboard);
    canvas?.removeEventListener?.('click', selectPin);
    windowRef.removeEventListener('message', onMessage);
  };
}
