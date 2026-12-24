import type { projectActions } from '../../src/shared/project.ts'

const digest = 'a'.repeat(64)
/** 立项以后每个动作一组能过的参数，不过的只能是因为这个群不给用。新增动作时，少写一个就过不了类型检查和下面两处测试。 */
export const goodArgs = (key: string): Record<keyof typeof projectActions, unknown[]> => ({
  read: [key], review: [key], recheck: [key], reviewLine: [key, digest, 'a1', 'seen'], pass: [key, digest], close: [key, digest], start: [key], setStep: [key, 1], repick: [key], openLook: [key, 'a1'],
  agreeCommands: [key, digest, ['check']], stopCheck: [key], plan: [key, 'release', true], release: [key, digest, ['money']], stopRelease: [key], lookRelease: [key, '编号'], markRelease: [key, '编号', 'live'],
  openSite: [key], setSite: [key, 'https://example.com', true], watchNow: [key], investigate: [key], setLimits: [key, { day: 5 }], limitMore: [key, { digest }, 5],
  backups: [], backupNow: [], restore: ['那一份', 'groups/groups.json'], seenRestored: [key], drafts: [], saveDraft: [key, null], clearLetter: [key, '编号'], notes: [], saveNote: ['idea', null],
})
