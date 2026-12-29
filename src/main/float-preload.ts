import { contextBridge, ipcRenderer } from 'electron'
import type { FloatBridge, FloatView } from '../shared/float.ts'

const bridge: FloatBridge = {
  onView(listener) { ipcRenderer.on('float:view', (_event, view: FloatView) => listener(view)) },
  over: inside => ipcRenderer.send('float:over', inside),
  drag: phase => ipcRenderer.send('float:drag', phase),
  press: item => ipcRenderer.send('float:press', item),
  menu: item => ipcRenderer.send('float:menu', item),
}
contextBridge.exposeInMainWorld('floatBar', bridge)
