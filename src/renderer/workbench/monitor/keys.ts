/** 网页的按键事件，或 React 包了一层的。 */
type Key = Pick<KeyboardEvent, 'key' | 'keyCode' | 'isComposing'>
type Pressed = Key | { readonly nativeEvent: Key }
const raw = (event: Pressed): Key => 'nativeEvent' in event ? event.nativeEvent : event
/** 输入法正在选词：这时的回车、Esc 只跟候选词有关。 */
export const isComposing = (event: Pressed) => { const { isComposing, keyCode } = raw(event); return isComposing || keyCode === 229 }
/** 真的按了 Esc。工作台里判断 Esc 都走这里（tests/renderer/escape-key.spec.ts 守着）。 */
export const isEscape = (event: Pressed) => raw(event).key === 'Escape' && !isComposing(event)
