/** 只看发出去以后的事时，把「等几秒再发」换成马上发。等的那几秒由 undo.client.spec.tsx 单独测。 */
const none = new Map()
export const hold = (_key: string, _label: string, run: () => void) => run()
export const takeBack = () => {}
export const useHeld = () => none
export const HOLD_MS = 0
