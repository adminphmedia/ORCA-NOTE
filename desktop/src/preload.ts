import { contextBridge, ipcRenderer } from 'electron';

const calls = ['stav', 'prihlasit', 'overit', 'znovu', 'obrazovky', 'vyresit', 'soubory', 'odpojit'] as const;
contextBridge.exposeInMainWorld('orca', {
  ...Object.fromEntries(calls.map((name) => [name, (...args: unknown[]) => ipcRenderer.invoke(name, ...args)])),
  onStav: (listener: (v: unknown) => void) => { ipcRenderer.on('stav', (_e, v) => listener(v)); },
});
