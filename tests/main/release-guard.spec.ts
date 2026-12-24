import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { cutShort, leads, mentions, pushes, releaseGuard, stepParts, type Held } from '../../src/main/release-guard.ts'
import { commandParts as split } from '../../src/main/observed-command.ts'

const steps = ['pnpm build && node scripts/push-site.mjs --to main && ./工具/切换.sh now', 'sh 退回.sh', 'npm run deploy:site']
const guard = (command: string, registered = steps) => releaseGuard(command, registered, split)

it.each([
  steps[0]!, steps[1]!, steps[2]!,
  'cd /srv/项目 && pnpm build && node scripts/push-site.mjs --to main && ./工具/切换.sh now', 'node scripts/push-site.mjs --to main', 'node ./scripts/push-site.mjs --to main --verbose',
  'pnpm install; node scripts/push-site.mjs --to main | tee log', './工具/切换.sh now', 'bash 工具/切换.sh now', 'bash -x ./工具/切换.sh now', '/Users/alice/项目/工具/切换.sh now', 'cd 工具 && ./切换.sh now',
  './退回.sh', 'bash 退回.sh', 'sh ./退回.sh 2>&1', 'zsh -c "sh 退回.sh"', "bash -lc 'cd x && sh 退回.sh'", 'RELEASE_COMMIT=abc sh 退回.sh', 'env A=1 nohup sh 退回.sh &', 'timeout 600 sh 退回.sh', 'sudo sh 退回.sh', 'echo "$(sh 退回.sh)"',
  'pnpm deploy:site', 'pnpm run deploy:site', 'yarn deploy:site', 'npm run deploy:site -- --yes', 'if true; then sh 退回.sh; fi', 'eval "sh 退回.sh"', "sh '退回.sh'",
])('登记过的上线、退回步骤，换个写法也直接拒绝：%s', command => { expect(guard(command)).toBe('registered') })

it.each([
  'git push', 'git push origin main', 'git -C ../别处 push --force', 'cd 项目 && git add -A && git commit -m "改好了" && git push', 'git push --tags 2>&1', 'git -c user.name=a push origin HEAD:main', 'gh release create v1 --notes x', 'gh workflow run deploy.yml', 'gh pr merge 3 --squash',
  'npm publish', 'npm publish --access public', 'pnpm -r publish', 'yarn npm publish', 'cargo publish', 'twine upload dist/*', 'python -m twine upload dist/*', 'gem push a.gem', 'docker push me/app:1', 'docker buildx build --push -t me/app .', 'npx semantic-release',
  'rsync -avz dist/ me@example.com:/srv/www/', 'rsync -a --delete -e "ssh -p 2222" dist/ server:/srv/', 'scp -r dist me@10.0.0.1:/srv', 'scp a.tar "$HOST:/srv/"', 'sftp me@example.com', 'ssh server "cd /srv/app && git pull && systemctl restart app"', 'ssh -p 22 me@server sudo systemctl restart nginx', 'tar cz dist | ssh server "tar xz -C /srv"', 'curl -T dist.zip ftp://example.com/',
  'aws s3 sync dist s3://bucket/', 'aws --profile a s3 cp a.js s3://bucket/a.js', 'gsutil -m rsync -r dist gs://bucket', 'gcloud app deploy', 'gcloud run deploy site --image x', 'ossutil cp -r dist oss://bucket/', 'rclone sync dist remote:site',
  'vercel', 'vercel --prod', 'npx vercel@latest deploy --prod', 'pnpm dlx vercel --prod', 'netlify deploy --prod', 'npx netlify deploy', 'wrangler deploy', 'npx wrangler pages deploy dist', 'firebase deploy --only hosting', 'fly deploy', 'flyctl deploy', 'railway up', 'surge dist', 'npx gh-pages -d dist', 'eb deploy', 'kubectl apply -f k8s/', 'terraform apply -auto-approve', 'sls deploy', 'cdk deploy', 'supabase functions deploy hello', 'eas submit',
  'npm run deploy', 'pnpm deploy:prod', 'yarn publish', 'make deploy', './deploy.sh', 'bash scripts/deploy-prod.sh', 'node scripts/deploy.mjs', 'python3 deploy.py', 'zsh -c "git push"', 'CI=1 npm run release',
])('常见的发布写法，转成「允许这一次」：%s', command => { expect(guard(command)).toBe('publish') })

it.each([
  'git status', 'git diff HEAD~1', 'git log --oneline -5', 'git commit -m "准备 git push"', 'git stash push -m 先放着', 'git remote -v', 'git push --dry-run', 'git fetch origin', 'git pull', 'git branch deploy', 'git checkout release/1.0', 'gh pr view 3', 'gh release list', 'gh run watch',
  'pnpm build', 'pnpm test', 'pnpm install', 'pnpm typecheck && pnpm test', 'npm run build', 'npm ci', 'npx vitest run tests/release.spec.ts', 'npx vitest run tests/deploy.spec.ts', 'npx tsc --noEmit', 'node --test deploy.test.js', 'node --check scripts/deploy.mjs', 'bash -n deploy.sh', 'cargo build --release', 'cargo test', 'go build ./...', 'npm publish --dry-run', 'npm pack', 'make', 'make build', 'docker build -t app .', 'docker ps',
  'cat deploy.sh', 'ls 上线', 'rg "git push" .', 'grep -rn "npm publish" docs', 'echo "npm publish"', "echo 'sh 退回.sh'", 'cat 退回.sh', 'sed -n 1,20p scripts/push-site.mjs', "cat <<'EOF' > 说明.md\ngit push\nsh 退回.sh\nEOF", '# git push\nls', 'vim deploy.sh',
  'ssh server', 'ssh server "tail -n 100 /var/log/app.log"', 'ssh server ls /srv', 'ssh -p 22 me@server cat /srv/版本', 'ssh server "systemctl status app"', 'scp me@server:/srv/a.log .', 'rsync -a src/ ../备份/', 'rsync -a server:/srv/logs/ ./logs/', 'curl -s https://example.com', 'curl -X POST http://127.0.0.1:3000/api', 'aws s3 ls', 'aws s3 cp s3://bucket/a.js .', 'gcloud config list',
  'vercel dev', 'vercel env ls', 'vercel --version', 'npx vercel logs', 'netlify dev', 'netlify status', 'wrangler dev', 'wrangler tail', 'firebase emulators:start', 'fly status', 'fly logs', 'kubectl get pods', 'terraform plan', 'mkdir -p dist', 'python3 scripts/make.py', 'sh 查.sh', '',
])('平常的查看、构建、测试不拦：%s', command => { expect(guard(command)).toBeUndefined() })

it('上线步骤里的平常几步单独跑不拦，整串照做才算', () => {
  const registered = ['pnpm install && pnpm build && cp -R dist/ /srv/site']
  for (const command of ['pnpm install', 'pnpm build', 'pnpm install && pnpm build', 'cp a b']) expect(guard(command, registered), command).toBeUndefined()
  expect(guard(registered[0]!, registered)).toBe('registered')
  // 只有一步的，那一步就是上线。
  expect(guard('cp -R dist/ /srv/site', ['cp -R dist/ /srv/site'])).toBe('registered')
  expect(guard('cp -R dist/ /tmp/看看', ['cp -R dist/ /srv/site'])).toBeUndefined()
  expect(guard('git push origin main', ['git push origin main'])).toBe('registered')
  expect(guard('git push origin main', [])).toBe('publish')
})

it.each<[string, string]>([
  ['npm run online', 'npm run -s online'], ['npm run online', 'npm --prefix . run online'], ['npm run online', 'pnpm -C . online'], ['npm run online', 'pnpm --silent online'], ['npm run online', 'npm run --prefix=. online'], ['npm run online', 'yarn --cwd . online'], ['npm run online', 'npm -w web run online'], ['npm run online', 'pnpm -w online'],
  ['node scripts/push-site.mjs --to main', 'node --no-warnings scripts/push-site.mjs --to main'], ['node scripts/push-site.mjs --to main', 'node -r dotenv/config scripts/push-site.mjs --to main'], ['node scripts/push-site.mjs --to main', 'node "$PWD/scripts/push-site.mjs" --to main'], ['node scripts/push-site.mjs --to main', 'node "$(pwd)/scripts/push-site.mjs" --to main'],
  ['node scripts/push-site.mjs --to main', 'node scripts/push-site.mjs --to=main'], ['node scripts/push-site.mjs --to=main', 'node scripts/push-site.mjs --to main'], ['node scripts/push-site.mjs --to main', 'npx tsx scripts/push-site.mjs --to main'], ['node scripts/push-site.mjs --to main', 'node scripts/push-site.mjs --verbose --to main'],
  ['sh 退回.sh', "bash <<'EOF'\nsh 退回.sh\nEOF"], ['sh 退回.sh', "cat <<EOF | sh\ncd /srv\nsh 退回.sh\nEOF\nls"], ['sh 退回.sh', 'cat 退回.sh | sh'], ['sh 退回.sh', 'sh < 退回.sh'], ['sh 退回.sh', 'bash -s < ./退回.sh'], ['sh 退回.sh', 'echo "sh 退回.sh" | bash'],
  ['sh 退回.sh', 'bash -euo pipefail 退回.sh'], ['sh 退回.sh', 'bash -o errexit 退回.sh'], ['sh 退回.sh', 'env -S "sh 退回.sh"'], ['sh 退回.sh', 'find . -name 退回.sh -exec sh {} \\;'], ['sh 退回.sh', 'find . -maxdepth 1 -exec sh 退回.sh \\;'],
  ['pnpm test && bash build-and-upload.sh', 'bash build-and-upload.sh'], ['pnpm test && npm run build-and-upload', 'npm run build-and-upload'], ['pnpm build && rsync -a build/ me@server:/srv', 'rsync -a build/ me@server:/srv'],
  ['make', 'make'], ['vercel', 'npx vercel'],
])('登记的是「%s」，加个常见参数、换种喂法也直接拒绝：%s', (step, command) => { expect(guard(command, [step])).toBe('registered') })

it.each<[string, string]>([
  ['make', 'make test'], ['make', 'make build'], ['vercel', 'vercel dev'], ['vercel', 'vercel logs'], ['vercel', 'vercel --version'], ['sh 退回.sh', 'bash -n 退回.sh'], ['sh 退回.sh', 'sh -n 退回.sh'], ['node scripts/push-site.mjs', 'node --check scripts/push-site.mjs'],
  ['node scripts/site.mjs release', 'node scripts/site.mjs build'], ['node scripts/build.mjs && node scripts/push-site.mjs', 'node scripts/build.mjs'], ['pnpm test && bash build-and-upload.sh', 'pnpm test'], ['node scripts/index.js', 'node src/index.js'],
  ['sh 退回.sh', "cat > 说明.md <<'EOF'\nsh 退回.sh\nEOF"], ['sh 退回.sh', "rg 'sh < 退回.sh' ."],
])('登记的是「%s」，平常命令不拦：%s', (step, command) => { expect(guard(command, [step])).toBeUndefined() })

it('同一个上线脚本换了参数，认不准，转成问他；登记的只有程序名时，带发布参数的也问', () => {
  expect(guard('node scripts/push-site.mjs --to staging', ['node scripts/push-site.mjs --to main'])).toBe('publish')
  expect(guard('vercel --prod', ['vercel'])).toBe('publish')
})

it.each([
  'pnpm -C web deploy', 'npm --prefix web run deploy', 'pnpm --filter web deploy', 'pnpm --filter web run deploy', 'pnpm --filter=web deploy', 'yarn workspace web deploy', 'npm run -w web deploy', 'npm run --workspace web deploy', 'npm --prefix web exec vercel -- --prod', 'npx -p vercel vercel --prod',
  'helm upgrade app chart --version 1.2.3', 'eb deploy --version v1', 'rsync -a -h --delete dist/ me@s:/srv/', 'npx hexo deploy', 'hexo d -g', 'hexo generate --deploy', 'mkdocs gh-deploy', 'npx docusaurus deploy', 'gcloud builds submit --tag x', 'aws s3api put-object --bucket b --key k --body a', 'curl -F file=@a https://example.com/upload', 'curl -Ffile=@a https://example.com', 'curl --form file=@a https://example.com',
  'bash <<EOF\nnpm test\ngit push\nEOF', "ssh server <<'EOF'\ncd /srv/app\nsystemctl restart app\nEOF", 'ssh server bash <<EOF\nrm -rf /srv/old\nEOF', 'node --no-warnings scripts/deploy.mjs', 'bash -euo pipefail scripts/deploy.sh',
])('带上子项目、版本这些参数的发布写法，也问他：%s', command => { expect(guard(command)).toBe('publish') })

it.each([
  'pnpm --filter web build', 'pnpm -C web test', 'npm --prefix web run build', 'yarn workspace web test', 'npm --version', 'helm version', 'npm --dry-run publish', 'hexo server', 'hexo generate', 'mkdocs build', 'mkdocs serve', 'npx docusaurus build', 'gcloud builds list', 'aws s3api list-buckets', 'curl -F file=@a http://127.0.0.1:3000/upload', 'curl -F name=a https://example.com', 'curl -T a http://localhost:3000/a',
  'ssh server <<EOF\ntail -n 5 /var/log/a.log\nEOF', 'python3 <<EOF\nprint("git push")\nEOF', 'find . -name deploy.sh', 'find . -name "*.sh" -exec cat {} +', 'bash --version',
])('带上子项目参数的平常命令不拦：%s', command => { expect(guard(command)).toBeUndefined() })

it('太长、没法查的转成问他；只是往文件里写长内容的不算', () => {
  expect(guard('echo a; '.repeat(5000))).toBe('publish')
  expect(guard(`bash <<'EOF'\n${'echo a\n'.repeat(5000)}EOF`)).toBe('publish')
  expect(guard(`cat > 长文.md <<'EOF'\n${'一行字\n'.repeat(20_000)}EOF`)).toBeUndefined()
  // 长内容后面接着的那条照查。
  expect(guard(`cat > 长文.md <<'EOF'\n${'一行字\n'.repeat(20_000)}EOF\ngit push`)).toBe('publish')
})

/** 项目停在 main，远端另有发布分支和放成品的分支，打过 v1.0，public 是子模块。 */
const held: Held = { branch: 'main', remotes: ['origin', 'upstream'], theirs: ['main', 'production', 'gh-pages', '发布/线上'], tags: ['v1.0'], inner: ['public', 'web/主题'] }
const aim = async (run: string, files: Record<string, string> = {}, more: Partial<Held> = {}) => pushes(await stepParts(run, split, async path => files[path]), { ...held, ...more })
/** 下面每一组都记下来，前面先换过文件夹的再跑一遍。 */
const cases: [string, unknown][] = [], all = (want: unknown, runs: string[]) => { for (const run of runs) cases.push([run, want]); return runs }
/** 副本里的分支就停在点头那一版，写分支名、写 HEAD、写变量、什么都不写，推的都是它。只查推不推得回旧的。 */
const forced = ['git push --force origin main', 'git push -f', 'git push --force', 'git push -f origin main:main', 'git push -f origin refs/heads/main', 'git push --all -f origin', 'git push -f origin "$BRANCH"', 'pnpm build && git -C . push -f origin main', 'bash -c "git push -f origin main"', 'git push -fu origin main']
it.each(all(undefined, [
  ...forced, 'git archive main | ssh server "tar x -C /srv"', 'git reset --hard main && rsync -a ./ s:/srv/', 'git merge main', 'git checkout main && pnpm build', 'git push --force origin "${RELEASE_COMMIT}:main" main',
  'git push --force origin "$RELEASE_COMMIT:main"', 'git push -f origin ${RELEASE_COMMIT}:refs/heads/main', 'git push origin +HEAD:main', 'git push --force-with-lease=main origin HEAD:main', 'git push -o ci.skip -f origin "$RELEASE_COMMIT:main"', 'git push origin --delete old', 'git push origin :old',
  'git checkout -b 临时 && sh 传.sh', 'git fetch origin main', 'rsync -a dist/ s:/srv/', 'sh 没有这个文件.sh', 'git push --dry-run origin main', 'git push -n',
]))('推的就是点头的那一版，也推得回旧的，或者不推代码：%s', async run => { expect(await aim(run)).toBeUndefined() })
it.each(all('forward', [
  'git push origin main', 'git push', 'git push origin', 'git push --all origin', 'git push origin HEAD', 'git push -u origin main', 'git push --follow-tags', 'git push origin "$BRANCH"', 'git push origin "$RELEASE_COMMIT:main"', 'git push origin HEAD:main', 'git push origin +main 别的', 'bash -c "git push origin main"', 'pnpm build && git -C . push origin main', 'git push origin refs/heads/main', 'git push origin "$RELEASE_COMMIT:main" main',
  'git push git@example.com:a/b.git main:gh-pages', 'git subtree push --prefix dist origin gh-pages',
  // 在副本里先提交再推的，远端多了那次提交，下一次就推不动了。
  'git add -f dist && git commit -m 产物 && git push origin HEAD:refs/heads/main', 'cd dist && git add -A . && git commit -m x && git push origin main', 'git checkout --orphan gh-pages && git commit -m x && git push origin gh-pages',
  'git push origin main && cd dist && git init && git push -f git@example.com:a/b.git main', 'cd "$PWD/dist" && git push origin main', 'cd "$(git rev-parse --show-toplevel)" && git push', 'cd /srv/别处 && ls && cd - && git push origin main',
  // 位置写在变量里、又不是步骤自己建的，当成还在副本里：多半是脚本自己所在的文件夹。
  'cd "$别处" && git push origin main',
]))('推得上新的、推不回旧的：%s', async run => { expect(await aim(run)).toBe('forward') })
it.each(all(undefined, [
  'git push origin v1.0', 'git push origin v1.0:v1.0', 'git tag -f 上一版 origin/main && git push -f origin 上一版', 'git tag -f 线上 "$RELEASE_COMMIT" && git push -f origin 线上', 'git tag v1 && git push origin v1', 'git tag -a -m 说明 "$TAG" && git push origin "$TAG"', 'git push origin --tags', 'git push origin tag v1', 'git push origin refs/tags/v1', 'git push origin HEAD:refs/tags/v1',
]))('只推标签的不算推代码：%s', async run => { expect(await aim(run)).toBeUndefined() })
it.each(all(undefined, [
  'git push -f git@example.com:a/b.git main:gh-pages', 'cd dist && git init && git add -A && git commit -m x && git push -f git@example.com:a/b.git main:gh-pages', 'git clone git@example.com:a/pages.git out && cd out && git push origin main', 'git init && git push origin main',
  'cd /srv/发布用的 && git pull && git commit -am x && git push origin main', 'cd ~/发布用的 && git push', 'cd "$HOME/发布用的" && git push', 'cd ../发布用的 && git push', 'git -C /srv/发布用的 push origin main', 'git push $1 origin main', 'git push "$@"', 'git push ${FORCE_FLAG} origin main',
  // 分支先对上远端的，每次都在它后面接着提交，不用强制。
  'git fetch origin gh-pages && git checkout -B gh-pages origin/gh-pages && git commit -m x && git push origin gh-pages', 'git checkout gh-pages && git commit -am x && git push origin gh-pages', 'git fetch && git reset --soft origin/main && git commit -m 换回 && git push origin main',
]))('推到别的仓库、认不准推的是哪一份的，不拦：%s', async run => { expect(await aim(run)).toBeUndefined() })
it.each(all('mirror', ['git push --mirror', 'git push -f --mirror origin', 'git push --prune origin "refs/heads/*"', 'git clone --mirror a b && git push --mirror c', 'bash -c "git push --mirror origin"']))('会删掉远端别的分支：%s', async run => { expect(await aim(run)).toBe('mirror') })
it.each(all('pulled', [
  'git pull', 'git pull && git push -f origin main', 'git pull --rebase origin main && pnpm build', 'git fetch && git reset --hard origin/main', 'git fetch origin main && git merge FETCH_HEAD', 'git fetch && git checkout origin/main && pnpm build', 'git rebase origin/main', 'cd web && git pull',
]))('把远端现在的内容取下来，做出来的不是点头那一版：%s', async run => { expect(await aim(run)).toBe('pulled') })
/** 副本里只有当前分支停在点头那一版。换到别的分支，拿到的是远端现在那份：退回时什么都没变，却会记成已退回。 */
it.each(all('pulled', [
  'git checkout production && git merge main && git push origin production', 'git checkout production && git merge main && git push -f origin production', 'git checkout -B production origin/production && git merge main && git push origin production', 'git checkout -t origin/production && git merge --no-ff -m 发布 main && git push',
  'git switch production && git rebase main && git push -f origin production', 'git checkout production && git cherry-pick main && git push origin production', 'git checkout production && git revert --no-edit HEAD && git push origin production', 'git checkout 发布/线上 && git merge main',
  'git fetch origin && git reset --hard origin/production && git push -f origin HEAD:production', 'git fetch && git reset --hard origin/main~1 && git push -f origin main', 'git reset --hard refs/remotes/origin/production', 'git reset --hard upstream/main', 'git reset --soft origin/main && git push origin main',
  'git checkout production && git push origin production', 'git checkout production && pnpm build', 'git switch production && rsync -a ./ s:/srv/', 'git switch production && rsync -a ./ s:/srv/ && git switch main', 'git checkout production && ssh server restart && git checkout -',
  'git push origin main && git checkout production && git push origin production', 'git push -f origin origin/main:production', 'git push -f origin "$(git rev-parse origin/main):production"', 'git archive origin/main | ssh server "tar x -C /srv"', 'git checkout origin/production -- . && rsync -a ./ s:/srv/', 'git restore --source=origin/production . && pnpm build',
  // 没放进自己的内容，只提交一笔空的去触发平台，线上还是原来那版。
  'git checkout production && git commit --allow-empty -m 触发 && git push origin production',
  'git worktree add 出 production && cd 出 && git merge main && git push origin production', 'git worktree add ../出 production && git -C ../出 merge main && git -C ../出 push origin production', 'git worktree add -B 新的 "$dir" origin/production && cd "${dir}" && git merge main', 'git worktree add /tmp/出 production && cd /tmp/出 && rsync -a ./ s:/srv/',
  'git clone git@example.com:a/主题.git 主题 && git checkout production && git merge main && git push origin production', 'git fetch origin && git checkout 没见过的 && git merge main', 'git fetch origin 线上的:线上的 && git checkout 线上的 && git merge main', 'git checkout "$BRANCH" && git merge main && git push origin "$BRANCH"',
  'git remote add 别处 git@example.com:a/b.git && git fetch 别处 && git reset --hard 别处/main', 'git checkout production && git checkout package.json && git merge main', 'bash -c "git checkout production && git merge main"',
]))('换到别的分支，拿到的是远端现在的内容：%s', async run => { expect(await aim(run)).toBe('pulled') })
it('项目停在别的分支、不在任何分支、在子文件夹里：一样认得出', async () => {
  for (const run of ['git checkout main && git push origin main', 'git switch main && sh 传.sh', 'git checkout main && git merge dev && git push origin main']) {
    expect(await aim(run, {}, { branch: 'dev' }), run).toBe('pulled')
    expect(await aim(run, {}, { branch: undefined }), run).toBe('pulled')
  }
  expect(await aim('git reset --hard origin/main && git push -f origin HEAD:refs/heads/main', {}, { branch: undefined })).toBe('pulled')
  expect(await aim('cd .. && git checkout production && git merge main', {}, { prefix: 'web' })).toBe('pulled')
  expect(await aim('cd ../.. && git pull', {}, { prefix: 'web' })).toBeUndefined()
  expect(await aim('git push -f origin dev:main && git push -f origin HEAD:production', {}, { branch: 'dev' })).toBeUndefined()
  expect(await aim('sh 发.sh', { '发.sh': 'set -e\ngit checkout main\ngit merge dev\ngit push origin main\n' }, { branch: 'dev' })).toBe('pulled')
})
it.each(all('older', ['git reset --hard HEAD~1 && git push -f origin main', 'git checkout HEAD^ && pnpm build', 'git push -f origin HEAD~1:main', 'git push -f origin "${RELEASE_COMMIT}^:main"', 'git revert --no-edit HEAD && git push origin HEAD:main', 'git revert --no-edit HEAD && git push -f origin main', 'git reset --soft HEAD~1 && git push -f origin main']))('副本已经是要上的那一版，再往前退就不是它了：%s', async run => { expect(await aim(run)).toBe('older') })
it.each(all(undefined, [
  // 换过去以后把做好的内容放进去、提交再推的，每次都接在远端后面，上线和退回都对。
  'git checkout gh-pages && cp -R dist/. . && git add -A && git commit -m x && git push origin gh-pages', 'git checkout gh-pages && git pull && cp -R dist/. . && git add -A && git commit --allow-empty -m x && git push origin gh-pages && git checkout main', 'git switch gh-pages && git checkout main -- dist && git commit -m x && git push',
  'git worktree add 出 gh-pages && cp -R dist/. 出 && cd 出 && git add -A && git commit -m x && git push origin gh-pages', 'git worktree add 出 gh-pages && cp -R dist/. 出 && git -C 出 add -A && git -C 出 commit -m x && git -C 出 push origin gh-pages', 'git worktree add -B gh-pages /tmp/出 origin/gh-pages && cd /tmp/出 && git commit -am x && git push origin HEAD:gh-pages', 'git worktree add --detach 出 "$RELEASE_COMMIT" && cd 出 && rsync -a ./ s:/srv/',
  'git submodule update --init && cd public && git add -A && git commit -m x && git push origin HEAD:main', 'git submodule update --init --recursive && git -C web/主题 pull && cd web/主题 && git push', 'git submodule add git@example.com:a/b.git 新的 && cd 新的 && git push',
  'git push origin $(git subtree split --prefix dist main):gh-pages --force', 'git push -f origin `git rev-parse HEAD`:main', 'git push origin $(git rev-parse HEAD):main --force',
  // 别的分支先对到点头那一版上再推，是对的。
  'git checkout production && git reset --hard main && git push -f origin production', 'git checkout -B production && git push -f origin production', 'git branch -f production main && git checkout production && git push -f origin production', 'git branch -M 线上 && git push -f origin 线上', 'git push -f origin main:production',
  'git push -f origin origin/main:上一版 && git push -f origin main', 'git commit -am 产物 && git push -f origin main && git reset --hard HEAD~1', 'git reset --soft HEAD~1 && git commit -m 合成一笔 && git push -f origin main', 'git checkout "HEAD^{commit}" && pnpm build', 'git fetch origin && git push --force-with-lease origin main', 'git checkout main && git checkout . && git push -f', 'git log origin/main..HEAD',
]))('推得对、也推得回旧的：%s', async run => { expect(await aim(run)).toBeUndefined() })
it.each(all('forward', ['cd public && git push origin main', 'git push origin $(git subtree split --prefix dist main):gh-pages', 'git checkout -b production && git push origin production', 'git push origin v1.0:main', 'git checkout production && git reset --hard main && git push origin production']))('没写强制，推不回旧的：%s', async run => { expect(await aim(run)).toBe('forward') })

const sends = async (run: string, files: Record<string, string> = {}) => { const to = new Set<string>(); pushes(await stepParts(run, split, async path => files[path]), held, to); return [...to] }
const targets: [string, string[]][] = [
  ['git push', ['']], ['git push origin main', ['origin']], ['git push -o ci.skip upstream v1.0', ['upstream']], ['git push -f origin main && git push upstream main && git push origin --tags', ['origin', 'upstream']], ['git push --mirror origin', ['origin']],
  ['git push git@example.com:a/b.git main:gh-pages', ['git@example.com:a/b.git']], ['git push "https://me:$TOKEN@example.com/a.git" main', ['https://me:$TOKEN@example.com/a.git']], ['git subtree push --prefix dist origin gh-pages', ['origin']], ['git lfs push upstream main', ['upstream']],
  ['git remote add 别处 git@example.com:a/b.git && git push 别处 main', ['git@example.com:a/b.git']], ['git remote set-url --push origin ../别处.git && git push', ['../别处.git']], ['git push "$REMOTE" main', ['*']],
  ['cd dist && git init && git push -f ../成品.git main', ['../成品.git']], ['cd dist && git init && git remote add origin git@example.com:a/b.git && git push -u origin main', ['git@example.com:a/b.git']],
  ['git clone git@example.com:a/pages.git out && cd out && git push', ['git@example.com:a/pages.git']], ['git worktree add 出 gh-pages && cd 出 && git push origin gh-pages', ['origin']],
  // 认不出推给谁的，不能一项都不列，也不能把变量原样写出来。
  ['git push ${1:-} origin main', ['*']], ['git push "https://$HOST/a.git" main', ['*']], ['git remote set-url origin "$URL" && git push', ['*']], ['cd dist && git init && git push -f "$URL" main', ['*']], ['git clone "$URL" out && cd out && git push', ['*']],
  // 用设置换地址的，和 set-url 一样；改写规则换了以后推到哪认不准。
  ['git config remote.origin.url ../别处.git && git push -f origin main', ['../别处.git']], ['git config remote.origin.pushurl ../别处.git && git config remote.origin.url ../没用上.git && git push', ['../别处.git']], ['git remote set-url --push origin ../别处.git && git remote set-url origin ../没用上.git && git push', ['../别处.git']], ['git config --local --replace-all remote.origin.pushurl ../别处.git && git push', ['../别处.git']], ['git config set remote.origin.pushurl ../别处.git && git push', ['../别处.git']],
  ['git -c remote.origin.pushurl=../别处.git push -f origin main', ['../别处.git']], ['git -c remote.origin.pushurl=../别处.git status && git push', ['']], ['git config --get remote.origin.url && git config user.name a && git -c user.name=a push', ['']],
  ['git config url.git@example.com:.insteadOf 缩写: && git push', ['*']], ['git -c url.https://example.com/.pushInsteadOf=缩写: push origin main', ['*']], ['git config remote.pushDefault upstream && git push', ['*']],
  ['git push --dry-run origin main', []], ['git fetch origin', []], ['ssh server "cd /srv && git push"', []], ['cd public && git submodule update --init && git push origin main', []],
]
it('推到哪几个远端、哪个地址，看得出来；写在变量里的认不准', async () => {
  for (const [run, to] of targets) expect(await sends(run), run).toEqual(to)
  expect(await sends('sh 发.sh', { '发.sh': 'git push origin main' })).toEqual(['origin'])
})

/** 脚本里很常见的开头：先到自己所在的文件夹。还有在括号里、别的脚本里换过文件夹，出来就不算的。 */
const elsewhere: Record<string, string> = { '去别处.sh': 'cd /tmp\nls\n' }
it.each([
  'DIR="$(cd "$(dirname "$0")" && pwd)"\ncd "$DIR"\n', 'ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"; cd "$ROOT_DIR"; ', 'ROOT=$(git rev-parse --show-toplevel); cd "$ROOT"; ', 'ROOT=$(pwd); cd /tmp; cd "$ROOT"; ', 'cd "${0:A:h}"; ', 'cd "${DIR}/.."; ', 'cd "$DIR"; cd ../..; ',
  '(cd "$(mktemp -d)" && ls); ', '(cd /tmp; (cd /srv); ls)\n', 'ls $(cd /tmp && ls); ', 'bash -c "cd /tmp && ls"; ', 'sh 去别处.sh; ', './去别处.sh && ',
])('前面先写 %s，查出来的和不写时一样', async before => {
  for (const [run, want] of cases) expect(await aim(before + run, elsewhere), run).toBe(want)
  for (const [run, to] of targets) expect(await sends(before + run, elsewhere), run).toEqual(to)
})
it('用 -C 写变量里的位置、source 进来的脚本换了文件夹，也认得', async () => {
  expect(await aim('git -C "$DIR" checkout production && git -C "$DIR" merge main && git -C "$DIR" push origin production')).toBe('pulled')
  expect(await sends('git -C "$DIR" push origin main')).toEqual(['origin'])
  expect(await aim('. ./去别处.sh && git push origin main', elsewhere)).toBeUndefined()
  // 自己建的、下载的还是别的仓库。
  for (const run of ['T=$(mktemp -d); cd "$T"; git init && git add -A && git commit -m x && git push -f git@example.com:a/b.git HEAD:main', 'git clone git@example.com:a/b.git "$OUT" && cd "$OUT/里面" && git pull && git push origin main']) expect(await aim(run), run).toBeUndefined()
})

it.each(['ssh server "cd /srv && git pull"', 'git fetch origin', 'git checkout origin/main -- CNAME', 'git merge-base HEAD origin/main'])('没有换掉副本里的内容：%s', async run => { expect(await aim(run)).toBeUndefined() })

it('写在脚本文件和包管理器脚本里的推送也查，一层套一层也查', async () => {
  const files = { '上线.sh': '#!/bin/sh\nset -e\npnpm build\ngit push origin main\n', 'web/推.sh': 'git push origin main', 'package.json': JSON.stringify({ scripts: { online: 'sh 上线.sh', postship: 'git push origin main', ship: 'echo 好', build: 'vite build' } }), 'web/package.json': JSON.stringify({ scripts: { go: './推.sh' } }), '读.mjs': 'git push origin main', '套.sh': 'sh 套.sh',
    '工具/外.sh': 'sh "$(dirname "$0")/里.sh"', '工具/外2.sh': 'cd "$(dirname "${BASH_SOURCE[0]}")/.."\nbash $(pwd)/工具/里.sh', '工具/外3.sh': '"${0%/*}"/里.sh', '工具/里.sh': 'git push origin main' }
  for (const run of ['sh 上线.sh', './上线.sh', 'npm run online', 'pnpm ship', 'cd web && sh 推.sh', 'pnpm -C web go', 'cd web && npm run go', 'sh 工具/外.sh', 'bash 工具/外2.sh', 'sh 工具/外3.sh']) expect(await aim(run, files), run).toBe('forward')
  for (const run of ['pnpm build', 'node 读.mjs', 'sh 套.sh', 'npm run 没有']) expect(await aim(run, files), run).toBeUndefined()
})

it('步骤直接叫到的脚本，哪种语言写的都把原文交出来；没叫到的不给', async () => {
  const files: Record<string, string> = { '推.mjs': '甲', '传.py': '乙', '上线.sh': 'node 推.mjs', Makefile: '丙', 'package.json': JSON.stringify({ scripts: { go: 'python3 传.py', other: '丁' } }), '说明.md': '戊' }
  const texts = async (run: string) => { const found = new Map<string, string>(); await stepParts(run, split, async path => files[path], found); return [...found.keys()].sort() }
  expect(await texts('node --no-warnings 推.mjs --to main')).toEqual(['推.mjs'])
  expect(await texts('sh 上线.sh && cat 说明.md')).toEqual(['上线.sh', '推.mjs'].sort())
  expect(await texts('npm run go')).toEqual(['package.json', '传.py'].sort())
  expect(await texts('make deploy')).toEqual(['Makefile'])
  const found = new Map<string, string>()
  await stepParts('npm run go', split, async path => files[path], found)
  expect(found.get('package.json')).not.toContain('丁')
})

it.each(['git push -f origin $RELEASE_COMMIT:refs/heads/main', 'git push -f origin "$RELEASE_COMMIT:refs/heads/main"', 'git push -f origin $RELEASE_COMMIT:gh-pages', 'git push -f origin $RELEASE_COMMIT:web', 'bash -c "git push -f origin $RELEASE_COMMIT:live"'])('步骤里没写花括号，会被 zsh 改掉几个字：%s', run => {
  expect(cutShort(run)).toBe(true)
  // 真的跑一遍 zsh 对照，不靠猜。云端的 Linux 上没有 zsh，只在 Mac 上对。
  if (process.platform === 'darwin') expect(execFileSync('/bin/zsh', ['-c', run.replace('git push -f origin', 'echo')], { encoding: 'utf8', env: { RELEASE_COMMIT: 'a'.repeat(40) } })).not.toContain('a'.repeat(40) + ':')
})
it.each(['git push -f origin "${RELEASE_COMMIT}:refs/heads/main"', 'git push -f origin $RELEASE_COMMIT:main', 'git push -f origin main', "bash -c 'git push -f origin $RELEASE_COMMIT:refs/heads/main'", 'bash -c "git push -f origin \\$RELEASE_COMMIT:refs/heads/main"', 'echo "$RELEASE_COMMIT: 好了"', 'sh 推.sh "$RELEASE_COMMIT"'])('不会被改字的不拦：%s', run => { expect(cutShort(run)).toBe(false) })

it('写着项目文件夹完整位置的认得出，只是名字像的不算', () => {
  const home = '/Users/alice', root = '/Users/alice/我的 项目/网站', finds = (text: string, dirs = [root]) => mentions(text, dirs, home)
  for (const text of [`cd "${root}" && ls`, `sh ${root}/推.sh`, "const dir = '/Users/alice/我的 项目/网站'", 'cd /Users/alice/我的\\ 项目/网站/dist', 'rsync -a ~/我的\\ 项目/网站/dist/ s:', 'cd "$HOME/我的 项目/网站"', 'cd "$HOME"/"我的 项目"/网站', 'cd "${HOME}/我的 项目/网站"', `file://${root}/a`]) expect(finds(text), text).toBe(true)
  for (const text of ['cd /Users/alice/我的 项目/网站2', 'cd "/Users/alice/我的 项目/网站-旧"', 'cd ~/我的\\ 项目', 'cd 网站', 'rsync -a dist/ s:/srv/网站']) expect(finds(text), text).toBe(false)
  expect(finds('sh /srv/别名/推.sh', [root, '/srv/别名'])).toBe(true)
})

it('写的是别处的位置，其实是指到项目里的链接，也认得出', async () => {
  const links: Record<string, string> = { '/Users/alice/旧 入口': '/Users/alice/项目', '/srv/web': '/Users/alice/项目/web', '/Users/alice/别的': '/Users/alice/别的' }, asked: string[] = []
  const real = async (path: string) => { asked.push(path); for (const [from, to] of Object.entries(links)) if (path === from || path.startsWith(from + '/')) return path.endsWith('没有') ? undefined : to + path.slice(from.length); return ['/Users', '/Users/alice', '/srv'].includes(path) ? path : undefined }
  const finds = (text: string) => leads(text, '/Users/alice/项目', '/Users/alice', real)
  for (const text of ["cd '/Users/alice/旧 入口' && git push origin main", 'cd /Users/alice/旧\\ 入口; ls', 'cd ~/旧\\ 入口/dist', 'cp "$HOME/旧 入口/页面.txt" .', 'sh "${HOME}"/"旧 入口"/没有', 'rsync -a /srv/web s:/srv/', 'dir=/srv/web', "const from = '/srv/web/dist'"]) expect(await finds(text), text).toBe(true)
  for (const text of ['cd /Users/alice/别的', 'cd /Users/alice/旧', 'curl https://example.com/srv/web', 'rsync -a dist/ s:/srv/web', 'cp ./srv/web .', 'a / srv/web', '//srv/web']) expect(await finds(text), text).toBe(false)
  // 很长的脚本里到处是斜杠，不能每个都去问一遍。
  asked.length = 0
  await finds('/a/b '.repeat(20_000))
  expect(asked.length).toBeLessThan(10)
})

it('很长、嵌套很深的命令也很快答完', () => {
  const began = Date.now()
  guard('echo a; '.repeat(20_000))
  guard('bash -c "'.repeat(2000) + 'x' + '"'.repeat(2000))
  guard('$('.repeat(5000))
  guard('a'.repeat(200_000))
  cutShort('"$'.repeat(100_000))
  mentions('~/'.repeat(100_000), ['/Users/alice/b'], '/Users/alice')
  expect(Date.now() - began).toBeLessThan(2000)
})
