import { createStandaloneApplication } from './standalone/application.js';
import { describeError } from './standalone/errors.js';
import { t } from './i18n/index.js';

if (import.meta.env.DEV && window.parent !== window && new URL(location.href).searchParams.get('embed') === '1') {
  const redact = (message) => {
    let safe = String(message || 'Unknown viewer error').replace(/https?:\/\/[^\s]+/g, '[URL omitted]');
    for (const secret of [import.meta.env.GOOGLE_MAPS_API_KEY, import.meta.env.CESIUM_ION_TOKEN]) {
      if (secret) safe = safe.replaceAll(secret, '[redacted]');
    }
    return safe.slice(0, 1000);
  };
  const forwardDiagnostic = (message) => {
    window.parent.postMessage({type: 'gev:diagnostic', message:redact(message),
      canvasInitialized:Boolean(document.querySelector('#cesiumContainer canvas'))}, '*');
  };
  window.addEventListener('error', (event) => forwardDiagnostic(event.message));
  window.addEventListener('unhandledrejection', (event) => forwardDiagnostic(event.reason?.message));
  const report = console.error.bind(console);
  console.error = (...args) => {
    const message = args.map((arg) => typeof arg === 'string' ? arg : arg?.message).filter(Boolean).join(' ');
    report(redact(message));
    forwardDiagnostic(message);
  };
}

const application = createStandaloneApplication({
  googleApiKey: import.meta.env.GOOGLE_MAPS_API_KEY,
  cesiumToken: import.meta.env.CESIUM_ION_TOKEN,
  allowQaRegistration: import.meta.env.DEV,
});

application.start().catch((error) => {
  console.error("God's Eye View initialization failed:", error);
  const loaderStatus = document.querySelector('#loading-screen .loader-status');
  loaderStatus.textContent = t('Error: {message}', {
    message: describeError(error),
  });
  loaderStatus.style.color = '#ff4444';
});

export { application };
