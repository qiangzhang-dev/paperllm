'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {join, resolve, dirname, basename} = require('node:path');
const {tmpdir} = require('node:os');
const {spawnSync} = require('node:child_process');

// Validate commit-triggered publication without connecting to a hosting site,
// reading any real origin, or changing project/global Git settings.
test('sync hook pushes only tested main commits to its configured upstream', {
  skip: spawnSync('git',['--version'],{windowsHide:true}).status !== 0 && 'Git is not installed',
}, async t => {
  const tmp = await fs.mkdtemp(join(tmpdir(),'paperdesk-git-test-'));
  t.after(async () => {
    if (dirname(resolve(tmp)) === resolve(tmpdir()) && basename(tmp).startsWith('paperdesk-git-test-'))
      await fs.rm(tmp,{recursive:true,force:true,maxRetries:8,retryDelay:150});
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_') && k.toUpperCase()!=='NODE_TEST_CONTEXT'));
  Object.assign(env,{GIT_CONFIG_GLOBAL:join(tmp,'empty.gitconfig'),GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'});
  function git(cwd,...args) {
    const r = spawnSync('git',args,{cwd,env,windowsHide:true,encoding:'utf8',timeout:20000});
    assert.equal(r.status,0, r.stderr || r.error?.message); return r.stdout.trim();
  }
  const work=join(tmp,'work'), remote=join(tmp,'origin.git');
  git(tmp,'init','--bare','-b','main',remote);git(tmp,'init','-b','main',work);
  // The fixtures live for seconds. Do not leave detached Git maintenance
  // processes holding the temporary directories open on Windows after push.
  for (const repo of [work,remote]) {
    git(repo,'config','gc.auto','0');git(repo,'config','maintenance.auto','false');
  }
  git(work,'config','user.name','Test Writer');git(work,'config','user.email','writer@example.invalid');
  git(work,'config','core.hooksPath','.githooks');
  git(work,'config','paperdesk.syncAfterCommit','true');
  await fs.mkdir(join(work,'.githooks'));await fs.mkdir(join(work,'tests'));
  const hook=join(work,'.githooks','post-commit');
  await fs.copyFile(join(__dirname,'..','.githooks','post-commit'),hook);await fs.chmod(hook,0o755);
  const testFile=join(work,'tests','smoke.test.cjs');
  await fs.writeFile(testFile,"require('node:test')('smoke',()=>{});");
  await fs.writeFile(join(work,'.gitignore'),'data/\n');
  await fs.mkdir(join(work,'data'));await fs.writeFile(join(work,'data','private.txt'),'synthetic test-only marker');
  git(work,'add','.');git(work,'commit','-m','initial');git(work,'remote','add','origin',remote);
  assert.equal(git(remote,'for-each-ref','refs/heads'),'', 'without upstream the hook must not publish');
  git(work,'push','-u','origin','main');
  await fs.writeFile(join(work,'app.txt'),'v2');git(work,'add','app.txt');git(work,'commit','-m','v2');
  const good=git(work,'rev-parse','HEAD');assert.equal(git(remote,'rev-parse','main'),good);
  assert.equal(git(remote,'ls-tree','-r','--name-only','main').includes('data/'),false);
  await fs.writeFile(testFile,"require('node:test')('failing',()=>{throw Error('fixture')});");
  git(work,'add','tests');git(work,'commit','-m','failing change');
  assert.notEqual(git(work,'rev-parse','HEAD'),good);assert.equal(git(remote,'rev-parse','main'),good);
  git(work,'switch','-c','draft');
  await fs.writeFile(testFile,"require('node:test')('ok',()=>{});");
  git(work,'add','tests');git(work,'commit','-m','unpublished draft');
  assert.equal(git(remote,'rev-parse','main'),good);
  assert.equal(git(remote,'for-each-ref','refs/heads/draft'),'');
});
