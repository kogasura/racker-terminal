import { describe, it, expect } from 'vitest';
import { claudeLocationFor, relocatedSpawn, withWslCd } from './claudeLocation';

const WSL_TAB = { shell: 'wsl.exe', args: ['-d', 'Ubuntu-22.04', '--cd', '/home/u/p'] };
const WIN_TAB = { shell: 'nu', cwd: 'C:\\dev\\racker-terminal' };

describe('claudeLocationFor — 記録した場所を起動先に使えるか', () => {
  it('WSL タブで distro が一致する Linux の絶対パスなら wsl の場所を返す', () => {
    expect(claudeLocationFor(WSL_TAB, { cwd: '/home/u/p/sub', distro: 'Ubuntu-22.04' })).toEqual({
      kind: 'wsl',
      dir: '/home/u/p/sub',
    });
  });

  it('Windows タブでドライブ文字始まりのパスなら windows の場所を返す（区切りは / でも \\ でもよい）', () => {
    expect(claudeLocationFor(WIN_TAB, { cwd: 'C:\\dev\\other' })).toEqual({
      kind: 'windows',
      cwd: 'C:\\dev\\other',
    });
    expect(claudeLocationFor(WIN_TAB, { cwd: 'd:/work' })).toEqual({ kind: 'windows', cwd: 'd:/work' });
  });

  it('distro が違えば使わない（同じ Linux パスは distro をまたいで存在する）', () => {
    expect(claudeLocationFor(WSL_TAB, { cwd: '/home/u/p/sub', distro: 'Debian' })).toBeNull();
  });

  it('Windows タブに Linux の記録は使わない（spawn の cwd に Linux パスを入れない）', () => {
    expect(claudeLocationFor(WIN_TAB, { cwd: '/home/u/p' })).toBeNull();
    expect(claudeLocationFor(WIN_TAB, { cwd: '/home/u/p', distro: 'Ubuntu-22.04' })).toBeNull();
  });

  it('-d の無い WSL タブに Windows の記録は使わない（既定 distro と Windows 側を同一視しない）', () => {
    const tab = { shell: 'wsl.exe', args: ['--cd', '/home/u/p'] };
    expect(claudeLocationFor(tab, { cwd: 'C:\\dev\\other' })).toBeNull();
    expect(claudeLocationFor(tab, { cwd: '/home/u/p/sub' })).toBeNull();
  });

  it('WSL タブに distro 付きの Windows パスが来ても使わない（パスの形で落とす）', () => {
    expect(claudeLocationFor(WSL_TAB, { cwd: 'C:\\dev', distro: 'Ubuntu-22.04' })).toBeNull();
  });

  it('相対パス・ドライブ文字だけ・UNC は使わない', () => {
    expect(claudeLocationFor(WIN_TAB, { cwd: 'dev\\other' })).toBeNull();
    expect(claudeLocationFor(WIN_TAB, { cwd: 'C:' })).toBeNull();
    expect(claudeLocationFor(WIN_TAB, { cwd: 'C:dev' })).toBeNull();
    expect(claudeLocationFor(WIN_TAB, { cwd: '\\\\server\\share' })).toBeNull();
    expect(claudeLocationFor(WSL_TAB, { cwd: 'home/u/p', distro: 'Ubuntu-22.04' })).toBeNull();
    expect(claudeLocationFor(WSL_TAB, { cwd: '~/p', distro: 'Ubuntu-22.04' })).toBeNull();
  });

  it('制御文字を含むパスは使わない', () => {
    expect(claudeLocationFor(WIN_TAB, { cwd: 'C:\\dev\nother' })).toBeNull();
    expect(claudeLocationFor(WSL_TAB, { cwd: '/home/u/p\u0000x', distro: 'Ubuntu-22.04' })).toBeNull();
    expect(claudeLocationFor(WSL_TAB, { cwd: '/home/u/p\u009bx', distro: 'Ubuntu-22.04' })).toBeNull();
  });

  it('記録が無い・null が紛れ込んでも落ちずに null を返す', () => {
    expect(claudeLocationFor(WIN_TAB, {})).toBeNull();
    expect(claudeLocationFor(WIN_TAB, { cwd: null as unknown as string })).toBeNull();
  });
});

describe('withWslCd', () => {
  it('--cd の値を差し替える', () => {
    expect(withWslCd(['-d', 'U', '--cd', '/home/u/p'], '/home/u/p/sub')).toEqual([
      '-d', 'U', '--cd', '/home/u/p/sub',
    ]);
  });

  it('--cd が無ければ末尾に足す（args が undefined でもよい）', () => {
    expect(withWslCd(['-d', 'U'], '/home/u/p')).toEqual(['-d', 'U', '--cd', '/home/u/p']);
    expect(withWslCd(undefined, '/home/u/p')).toEqual(['--cd', '/home/u/p']);
  });

  it('-- があれば、その前に足す（コマンドの引数にしない）', () => {
    expect(withWslCd(['-d', 'U', '--', 'bash', '-l'], '/home/u/p')).toEqual([
      '-d', 'U', '--cd', '/home/u/p', '--', 'bash', '-l',
    ]);
  });

  it('-- より後ろの --cd はコマンドの引数なので触らない', () => {
    expect(withWslCd(['-d', 'U', '--', 'tool', '--cd', 'x'], '/home/u/p')).toEqual([
      '-d', 'U', '--cd', '/home/u/p', '--', 'tool', '--cd', 'x',
    ]);
    expect(withWslCd(['--cd', '/a', '--', 'tool', '--cd', 'x'], '/home/u/p')).toEqual([
      '--cd', '/home/u/p', '--', 'tool', '--cd', 'x',
    ]);
  });

  it('元の配列を変更しない', () => {
    const args = ['-d', 'U', '--cd', '/home/u/p'];
    const out = withWslCd(args, '/home/u/p/sub');
    expect(args).toEqual(['-d', 'U', '--cd', '/home/u/p']);
    expect(out).not.toBe(args);
  });
});

describe('relocatedSpawn', () => {
  it('Windows は cwd だけを差し替える', () => {
    expect(relocatedSpawn({ args: ['-l'] }, { kind: 'windows', cwd: 'C:\\dev\\other' })).toEqual({
      cwd: 'C:\\dev\\other',
    });
  });

  it('WSL は --cd を差し替えた args を返し、cwd は必ず undefined', () => {
    const out = relocatedSpawn(
      { args: ['-d', 'U', '--cd', '/home/u/p'] },
      { kind: 'wsl', dir: '/home/u/p/sub' },
    );
    expect(out.args).toEqual(['-d', 'U', '--cd', '/home/u/p/sub']);
    expect(out.cwd).toBeUndefined();
  });

  it('場所が無い (null) なら何も差し替えない', () => {
    expect(relocatedSpawn({ args: ['-l'] }, null)).toEqual({});
  });
});
