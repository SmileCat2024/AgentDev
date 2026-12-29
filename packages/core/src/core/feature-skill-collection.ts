/**
 * Feature 自带 skills 的共享收集与注入。
 *
 * 旧 Agent 与 ThreadHost 共用同一条链路，避免宿主各自实现导致技能装配漂移：
 * 按传入的 Feature 顺序扫描 `dirname(feature.source)/skills`，在 Feature 初始化前
 * 交给名为 `skill` 的 Feature。同名冲突按先发现者优先（与 discoverMulti 的目录
 * 优先级一致）；工作区用户技能的覆盖优先级仍由 SkillFeature.onInitiate 保留。
 */
import { existsSync, realpathSync } from 'fs';
import { dirname, join, relative, sep } from 'path';
import { fileURLToPath } from 'url';

import { getPackageInfoFromSource, type AgentFeature } from './feature.js';
import { discover } from '../skills/loader.js';
import type { SkillMetadata } from '../skills/types.js';

export interface FeatureSkillInspectorEntry {
  name: string;
  description: string;
  root: number;
  path: string;
}

export interface FeatureSkillsCollection {
  /** 去重后的 Feature 自带 skills（按 Feature 顺序，先发现者优先） */
  skills: SkillMetadata[];
  /** 每个 Feature 原始发现的技能数量（与资源地址无关） */
  counts: Map<string, number>;
  /** 已知资源根时可供 inspector 上报的条目（path 相对包根） */
  inspectorSkills: Map<string, FeatureSkillInspectorEntry[]>;
}

export interface CollectFeatureSkillsOptions {
  /** 本次 runtime 的 Feature 包根 rootId 表（仅旧 Agent 的 inspector 需要） */
  resourceRootIds?: ReadonlyMap<string, number>;
}

/**
 * 收集所有 Feature 自带的 skills。
 *
 * 约定：Feature source 同级目录下存在 skills/ 目录则自动发现。
 * 同名 skill 只保留最先发现的来源，避免 SkillFeature 注册重复 capability。
 */
export async function collectFeatureSkills(
  features: Iterable<AgentFeature>,
  options: CollectFeatureSkillsOptions = {},
): Promise<FeatureSkillsCollection> {
  const collected: SkillMetadata[] = [];
  const seenNames = new Set<string>();
  const counts = new Map<string, number>();
  const inspectorSkills = new Map<string, FeatureSkillInspectorEntry[]>();

  for (const feature of features) {
    if (feature.name === 'skill') continue;
    if (!feature.source) continue;

    const filePath = feature.source.startsWith('file://')
      ? fileURLToPath(feature.source)
      : feature.source;
    const skillsDir = join(dirname(filePath), 'skills');
    if (!existsSync(skillsDir)) continue;

    const found = await discover({ dir: skillsDir });
    if (found.length === 0) continue;

    for (const skill of found) {
      if (seenNames.has(skill.name)) continue;
      seenNames.add(skill.name);
      collected.push(skill);
    }
    // 数量与资源条目分开记录：条目依赖资源根，数量不依赖。
    counts.set(feature.name, found.length);

    let pkgInfo;
    try {
      pkgInfo = feature.getPackageInfo?.() || getPackageInfoFromSource(feature.source);
    } catch {
      pkgInfo = null;
    }
    let packageRoot: string | null = null;
    try {
      if (pkgInfo?.root) packageRoot = realpathSync(pkgInfo.root);
    } catch {
      /* package root may be unavailable for dynamically supplied features */
    }
    if (!packageRoot) continue;
    const root = options.resourceRootIds?.get(feature.name);
    if (root === undefined) continue;
    const entries = found.flatMap((skill) => {
      try {
        const skillPath = realpathSync(skill.path);
        const packageRootLower = packageRoot!.toLowerCase();
        const skillPathLower = skillPath.toLowerCase();
        if (
          skillPathLower !== packageRootLower &&
          !skillPathLower.startsWith(packageRootLower + sep.toLowerCase())
        ) {
          return [];
        }
        return [{
          name: skill.name,
          description: skill.description,
          root,
          path: relative(packageRoot!, skillPath).split(sep).join('/'),
        }];
      } catch {
        return [];
      }
    });
    inspectorSkills.set(feature.name, entries);
  }

  return { skills: collected, counts, inspectorSkills };
}

/** 收集并在初始化前把 Feature 自带 skills 注入目标 SkillFeature。 */
export async function injectFeatureSkills(
  features: Iterable<AgentFeature>,
  skillFeature: { addFeatureSkills?: (skills: SkillMetadata[]) => void } | undefined,
  options: CollectFeatureSkillsOptions = {},
): Promise<FeatureSkillsCollection> {
  const collection = await collectFeatureSkills(features, options);
  if (collection.skills.length > 0 && skillFeature?.addFeatureSkills) {
    skillFeature.addFeatureSkills(collection.skills);
  }
  return collection;
}
