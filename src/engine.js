'use strict';
const fs = require('fs');
const path = require('path');
const { scan } = require('./scanner');
const { createNameForms, normalizePathKey, parsePathAliases, applyPathAliases } = require('./normalizer');
const { comparePair } = require('./comparator');
const { compileFilter } = require('./exclude');
const { writeReport } = require('./reporter');

/**
 * 执行一次完整对比并写出报告。
 * CLI 与 server 共用此入口。
 *
 * @param {object} opts resolveOptions() 的返回值（含 dirA/dirB/out/threshold 等）
 * @param {string|null} [envFile] 仅用于写进报告 meta
 * @param {(msg:string)=>void} [log] 进度输出，传 null 则静默
 * @returns {{reportData: object, jsonPath: string, htmlPath: string}}
 */
function runCompare(opts, envFile, log) {
  const say = typeof log === 'function' ? log : () => {};

  const dirA = opts.dirA && path.resolve(opts.dirA);
  const dirB = opts.dirB && path.resolve(opts.dirB);
  if (!dirA || !dirB) throw new Error('未指定项目目录：请在 .env 中设置 PROJECT_A / PROJECT_B');
  for (const d of [dirA, dirB]) {
    if (!fs.existsSync(d)) throw new Error(`目录不存在: ${d}`);
  }

  const nameA = opts.nameA || path.basename(dirA);
  const nameB = opts.nameB || path.basename(dirB);
  // {PROJECT} 归一化用的前缀：仓库内模块目录与项目目录不同名时由 PROJECTS 单独指定
  const prefixA = opts.prefixA || nameA;
  const prefixB = opts.prefixB || nameB;
  const formsA = createNameForms(prefixA);
  const formsB = createNameForms(prefixB);
  const filter = compileFilter(opts.include, opts.exclude);
  const pathAliases = parsePathAliases(opts.pathAlias);
  const outDir = path.resolve(opts.out || './output');

  say(`项目A: ${nameA}  (${dirA})`);
  say(`项目B: ${nameB}  (${dirB})`);
  if (filter.includePatterns.length) {
    say(`白名单 ${filter.includePatterns.length} 条:`);
    filter.includePatterns.forEach((p) => say(`  + ${p}`));
  } else {
    say('白名单: 未设置（全量对比）');
  }
  if (filter.excludePatterns.length) {
    say(`黑名单 ${filter.excludePatterns.length} 条:`);
    filter.excludePatterns.forEach((p) => say(`  - ${p}`));
  }
  if (pathAliases.length) {
    say(`路径别名 ${pathAliases.length} 条（仅影响配对与内容归一，不改文件、不影响过滤）:`);
    pathAliases.forEach((a) => say(`  ~ ${a.side || '两侧'}: ${a.anchor}${a.from}  =>  ${a.anchor}${a.to}`));
  }

  say('[1/3] 扫描文件...');
  const relsA0 = scan(dirA);
  const relsB0 = scan(dirB);
  say(`  A: ${relsA0.length} 个文件, B: ${relsB0.length} 个文件（过滤前）`);

  say('[2/3] 路径归一化并比较...');
  let excludedCount = 0;
  const keep = (rels, nameForms) => rels.filter((rel) => {
    const drop = !filter.keep(rel, normalizePathKey(rel, nameForms));
    if (drop) excludedCount++;
    return !drop;
  });
  const relsA = keep(relsA0, formsA);
  const relsB = keep(relsB0, formsB);
  say(`  排除 ${excludedCount} 个文件 -> A: ${relsA.length}, B: ${relsB.length}`);

  // 别名只施加在配对键上 —— 过滤已在上一步按真实路径完成，避免别名反过来改变过滤结果
  const mapA = new Map(relsA.map((rel) => [applyPathAliases(normalizePathKey(rel, formsA), pathAliases, 'A'), { full: path.join(dirA, rel), rel }]));
  const mapB = new Map(relsB.map((rel) => [applyPathAliases(normalizePathKey(rel, formsB), pathAliases, 'B'), { full: path.join(dirB, rel), rel }]));

  const commonKeys = [...mapA.keys()].filter((k) => mapB.has(k));
  const onlyA = [...mapA.keys()].filter((k) => !mapB.has(k)).sort();
  const onlyB = [...mapB.keys()].filter((k) => !mapA.has(k)).sort();

  const files = [];
  const cmpOpts = { similarityThreshold: opts.threshold, maxDiffLines: opts.maxDiffLines, pathAliases };
  let done = 0;
  for (const key of commonKeys) {
    const a = mapA.get(key), b = mapB.get(key);
    const r = comparePair(a.full, b.full, formsA, formsB, cmpOpts);
    files.push({
      key,
      relA: a.rel,
      relB: b.rel,
      status: r.status,
      similarity: r.similarity,
      sizeA: r.sizeA,
      sizeB: r.sizeB,
      linesA: r.linesA,
      linesB: r.linesB,
      noiseOnly: r.noiseOnly === true,
      diff: r.diff,
      fullDiff: r.fullDiff,
    });
    if (++done % 200 === 0) say(`  已比较 ${done}/${commonKeys.length}`);
  }
  for (const key of onlyA) {
    const e = mapA.get(key);
    files.push({ key, relA: e.rel, status: 'ONLY_A', sizeA: fs.statSync(e.full).size, sizeB: null, linesA: null, linesB: null, similarity: null, diff: null, fullDiff: null });
  }
  for (const key of onlyB) {
    const e = mapB.get(key);
    files.push({ key, relB: e.rel, status: 'ONLY_B', sizeA: null, sizeB: fs.statSync(e.full).size, linesA: null, linesB: null, similarity: null, diff: null, fullDiff: null });
  }
  files.sort((x, y) => x.key.localeCompare(y.key));

  const count = (status) => files.filter((f) => f.status === status).length;
  const reportData = {
    meta: {
      projectA: nameA, projectB: nameB, dirA, dirB,
      // 归一化前缀（供 /api/live-diff 现读磁盘时复用；与显示名可能不同）
      prefixA, prefixB,
      // 页面可切换的项目清单
      projects: (opts.projects || []).map((p) => ({ name: p.name, prefix: p.prefix, dir: p.dir })),
      generatedAt: new Date().toISOString(),
      threshold: opts.threshold,
      includePatterns: filter.includePatterns,
      excludePatterns: filter.excludePatterns,
      pathAliases: pathAliases.map((a) => `${a.side || '两侧'}: ${a.anchor}${a.from} => ${a.to}`),
      excludedCount,
      envFile: envFile || null,
    },
    summary: {
      common: commonKeys.length,
      identical: count('IDENTICAL'),
      sameByRename: count('SAME_BY_RENAME'),
      similar: count('SIMILAR'),
      diverged: count('DIVERGED'),
      onlyA: onlyA.length,
      onlyB: onlyB.length,
    },
    files,
  };

  say('[3/3] 生成报告...');
  const { jsonPath, htmlPath } = writeReport(reportData, outDir);
  return { reportData, jsonPath, htmlPath };
}

module.exports = { runCompare };
