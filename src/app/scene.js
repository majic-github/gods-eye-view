import { createApplicationOperations } from './operations.js';
import * as Cesium from 'cesium';
import {
  createApplicationViewer,
  installTrackpadPinchZoom,
} from '../app/viewer.js';
import { registerDataCredits } from '../data/dataCredits.js';
import { configureCreditKeyboardAccess } from '../creditKeyboard.js';
import { MapStackController } from '../mapStackController.js';
import { loadPhotorealisticTileset } from '../mapStartup.js';
import { initLogoGaze } from '../logoGaze.js';
import {
  uninstallRenderGovernor,
  governorRequestRender,
} from '../renderGovernor.js';
import { describeError } from './errors.js';
import { isEmbedded } from './embed.js';
import { t } from '../i18n/index.js';

/** Construct the application globe using the caller's local configuration. */
export async function createApplicationScene({
  requestServices,
  googleApiKey,
  googleTokens = null,
  cesiumToken,
  credits,
  MapController = MapStackController,
  mapOptions = {},
  loaderStatus,
  signal,
  defer,
}) {
  const operations = createApplicationOperations({
    requests: requestServices,
    signal,
  });
  defer(initLogoGaze());
  const previousKey = window.__GOOGLE_MAPS_API_KEY__;
  if (googleApiKey) {
    window.__GOOGLE_MAPS_API_KEY__ = googleApiKey;
    defer(() => {
      if (window.__GOOGLE_MAPS_API_KEY__ !== googleApiKey) return;
      if (previousKey === undefined) delete window.__GOOGLE_MAPS_API_KEY__;
      else window.__GOOGLE_MAPS_API_KEY__ = previousKey;
    });
  }
  loaderStatus.textContent = t('Configuring viewer...');
  // Provider attribution stays visible, including clean-view and recording.
  const creditContainer = document.createElement('div');
  creditContainer.id = 'cesium-credits';
  document.body.appendChild(creditContainer);
  defer(() => creditContainer.remove());
  const viewer = createApplicationViewer({
    container: 'cesiumContainer',
    creditContainer,
  });
  defer(() => {
    uninstallRenderGovernor(viewer);
    if (!viewer.isDestroyed()) viewer.destroy();
  });
  defer(installTrackpadPinchZoom(viewer));
  registerDataCredits(viewer, credits);
  configureCreditKeyboardAccess(document);
  loaderStatus.textContent =
    googleApiKey || googleTokens || cesiumToken
      ? t('Loading Google 3D Tiles...')
      : t('Loading the keyless globe...');
  const embedded = isEmbedded();
  const loadPhotoreal = () => loadPhotorealisticTileset(Cesium, { googleApiKey, googleTokens, cesiumToken });
  const photoreal = embedded ? { tileset: null, errors: [] } : await loadPhotoreal();
  const standard = embedded && new URLSearchParams(window.location.search).get('standard') === '1';
  const createPhotorealTileset = embedded && !standard && (googleApiKey || googleTokens || cesiumToken)
    ? async () => {
        const result = await loadPhotoreal();
        if (!result.tileset) throw new Error('3D imagery unavailable');
        return result.tileset;
      }
    : undefined;
  const tileset = photoreal.tileset;
  // A provider can finish after cancellation; retain ownership of its result.
  defer(() => {
    if (tileset && !tileset.isDestroyed()) {
      if (!viewer.scene.primitives.remove(tileset)) tileset.destroy();
    }
  });
  signal.throwIfAborted();
  if (tileset) {
    viewer.scene.primitives.add(tileset);
    // NOTE: Cesium World Terrain intentionally disabled — conflicts with Google 3D Tiles at high zoom.
    // Google Photorealistic 3D Tiles provide their own terrain/elevation.
    viewer.scene.globe.show = false;
    console.info(`[Init] Google 3D Tiles loaded via ${photoreal.route}.`);
  } else {
    if (photoreal.errors.length) {
      const tileError = photoreal.errors.at(-1);
      console.warn(
        '[Init] Google 3D Tiles unavailable, using the keyless globe:',
        tileError,
      );
      const tileErrorDetail = describeError(tileError);
      loaderStatus.textContent = t(
        'Google 3D Tiles unavailable ({detail}). Loading the keyless globe...',
        {
          detail: tileErrorDetail,
        },
      );
    }
    viewer.scene.globe.show = true;
  }

  loaderStatus.textContent = t('Initializing systems...');

  const mapStackController = new MapController(viewer, {
    requestRender: governorRequestRender,
    ...mapOptions,
    googleTileset: tileset,
    createPhotorealTileset,
    cesiumToken,
    initialStack: tileset ? 'photoreal' : 'esri-imagery',
    // Task 5 (height-datum fix): rebroadcast stack changes as a window
    // CustomEvent so data layers (CCTV per-regime ground resolution) can
    // react without coupling MapStackController to layer modules. Fires on
    // 'switching'/'ready'/'error'; listeners derive the surface regime from
    // live scene state, so intermediate emissions are harmless.
    onChange: (state) => {
      window.dispatchEvent(
        new CustomEvent('gev:map-stack-changed', { detail: state }),
      );
    },
    onError: (message) => console.warn('[MapStack]', message),
  });
  defer(() => mapStackController.destroy());
  if (embedded) {
    const imageryStatus = document.createElement('small');
    imageryStatus.setAttribute('role', 'status');
    imageryStatus.setAttribute('data-gev-imagery-status', '');
    imageryStatus.textContent = t('3D imagery unavailable');
    imageryStatus.hidden = true;
    imageryStatus.style.cssText = 'position:absolute;top:8px;left:8px;z-index:5;background:#06162b;color:white;padding:4px 8px;border-radius:4px';
    document.body.appendChild(imageryStatus);
    defer(() => imageryStatus.remove());
    const updateImagery = ({ activeId, switchOrigin }) => {
      imageryStatus.hidden = activeId !== 'osm' || switchOrigin !== 'automatic';
    };
    defer(mapStackController.subscribe(updateImagery));
  }
  if (embedded) {
    // Neither a basemap request nor Google/ion fallback can delay the embed
    // handshake. The existing globe accepts the requested camera immediately.
    void mapStackController.setStack('esri-imagery', { silent: true });
    if (createPhotorealTileset) {
      const upgrade = () => {
        if (!signal.aborted) void mapStackController.setStack('photoreal', { silent:true });
      };
      // Let the host's first view pick its camera before imagery upgrades.
      window.addEventListener('gev:embed-view-applied', upgrade, { once:true });
      defer(() => window.removeEventListener('gev:embed-view-applied', upgrade));
    }
  } else {
    await mapStackController.setStack(tileset ? 'photoreal' : 'esri-imagery', { silent: true });
  }

  signal.throwIfAborted();
  return { viewer, tileset, mapStackController, operations };
}
