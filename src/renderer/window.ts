import { getCurrentWindow } from '@tauri-apps/api/window';
import './window.css';

const current = getCurrentWindow();
const bar = document.querySelector<HTMLElement>('.title-row');
bar.setAttribute('data-tauri-drag-region', '');
const controls = document.createElement('div');
controls.className = 'window-controls';
bar.append(controls);

function control(name: string, action: () => Promise<void>) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-label', name);
  button.onclick = action;
  controls.append(button);
  return button;
}

control('Minimize', () => current.minimize());
const maximize = control('Maximize', () => current.toggleMaximize());
control('Close', () => current.close());
async function updateMaximize() {
  maximize.setAttribute('aria-label', await current.isMaximized() ? 'Restore' : 'Maximize');
}
current.onResized(updateMaximize);
updateMaximize();
