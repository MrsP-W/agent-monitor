import { Notification } from 'electron'

// 没人拿着的通知会被回收：点了没反应，还会从通知中心消失。留到点过或关掉为止。
const showing = new Set<Notification>()
export function showNotice(options: { title: string; body: string }, clicked: () => unknown) {
  const notice = new Notification(options)
  showing.add(notice)
  notice.on('click', () => { showing.delete(notice); return clicked() })
  notice.on('close', () => showing.delete(notice))
  notice.show()
}
