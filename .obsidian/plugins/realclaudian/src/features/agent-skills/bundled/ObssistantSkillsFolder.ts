import { createHash } from 'node:crypto';
import * as path from 'node:path';

import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import type { ClaudianSettings } from '@/core/types/settings';
import {
  AGENT_SKILLS_ROOT,
  CLAUDE_SKILLS_ROOT,
  resolveSkillsRoot,
} from '@/features/agent-skills/AgentSkillRepository';
import {
  OBSIDIAN_SKILL_FILES,
  OBSIDIAN_SKILLS_LICENSE,
  OBSIDIAN_SKILLS_SOURCE,
} from '@/features/agent-skills/bundled/obsidianSkills.generated';
import { t } from '@/i18n/i18n';

/** Records which bundled files Obssistant wrote, so updates replace only files the user has not edited. */
const BUNDLED_MANIFEST = '.obssistant-bundled.json';

interface BundledManifest {
  commit: string;
  /** Hash of each file as Obssistant last wrote it, keyed by its path in the skills folder. */
  files: Record<string, string>;
}

export interface SkillsFolderReport {
  root: string;
  installed: string[];
  updated: string[];
  /** Bundled files left alone because the user edited them. */
  kept: string[];
  /** Discovery folders that are real folders, so Obssistant would not replace them with a link. */
  blockedLinks: string[];
}

type SkillsFolderSettings = Pick<ClaudianSettings, 'skillsFolder' | 'installBundledSkills'>;

function digest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** The bundled files, with the MIT notice beside each skill. */
function bundledFiles(): Record<string, string> {
  const files: Record<string, string> = { ...OBSIDIAN_SKILL_FILES };
  for (const skill of new Set(Object.keys(OBSIDIAN_SKILL_FILES).map(file => file.split('/')[0]))) {
    files[`${skill}/LICENSE`] = OBSIDIAN_SKILLS_LICENSE;
  }
  return files;
}

/**
 * Obssistant's skills folder: one vault folder every provider pulls skills from. It holds the official Obsidian
 * skills that ship inside the plugin, and `.agents/skills` (Codex and other agents) and `.claude/skills` (Claude
 * Code) are linked to it. Links replace only missing paths or other links, never real folders; the Skills tab's Sync
 * moves an existing `.claude/skills` folder in. It runs only from that tab, never at startup: a vault's skills are not
 * Obssistant's to change unasked.
 */
export class ObssistantSkillsFolder {
  constructor(private readonly files: VaultFileAdapter) {}

  async reconcile(settings: SkillsFolderSettings): Promise<SkillsFolderReport> {
    const root = resolveSkillsRoot(settings);
    const report: SkillsFolderReport = { root, installed: [], updated: [], kept: [], blockedLinks: [] };
    await this.files.ensureManagedFolder(root);
    if (settings.installBundledSkills) await this.#installBundled(root, report);
    if (root !== AGENT_SKILLS_ROOT) await this.#link(AGENT_SKILLS_ROOT, root, report);
    await this.#link(CLAUDE_SKILLS_ROOT, root, report);
    return report;
  }

  async #installBundled(root: string, report: SkillsFolderReport): Promise<void> {
    const manifestPath = `${root}/${BUNDLED_MANIFEST}`;
    const previous = await this.#readManifest(manifestPath);
    const next: BundledManifest = { commit: OBSIDIAN_SKILLS_SOURCE.commit, files: {} };

    for (const [relativePath, content] of Object.entries(bundledFiles())) {
      const target = `${root}/${relativePath}`;
      const hash = digest(content);
      const exists = await this.files.verifyManagedPath(target, { expectedType: 'file', allowMissing: true });
      if (!exists) {
        await this.files.ensureManagedFolder(path.posix.dirname(target));
        await this.files.writeManagedFile(target, content);
        report.installed.push(relativePath);
        next.files[relativePath] = hash;
        continue;
      }
      const current = digest(await this.files.readManagedFile(target));
      if (current === hash) {
        next.files[relativePath] = hash;
      } else if (previous?.files[relativePath] === current) {
        // Still exactly what an earlier version shipped: safe to update.
        await this.files.writeManagedFile(target, content);
        report.updated.push(relativePath);
        next.files[relativePath] = hash;
      } else {
        report.kept.push(relativePath);
      }
    }
    await this.files.writeManagedFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  async #readManifest(manifestPath: string): Promise<BundledManifest | null> {
    try {
      if (!await this.files.verifyManagedPath(manifestPath, { expectedType: 'file', allowMissing: true })) return null;
      const parsed = JSON.parse(await this.files.readManagedFile(manifestPath)) as Partial<BundledManifest>;
      return parsed && typeof parsed.files === 'object' && parsed.files !== null
        ? { commit: String(parsed.commit ?? ''), files: parsed.files }
        : null;
    } catch {
      return null;
    }
  }

  async #link(linkPath: string, root: string, report: SkillsFolderReport): Promise<void> {
    const state = await this.files.inspectFolderLink(linkPath, root);
    if (state === 'linked') return;
    if (state === 'folder' || state === 'other') {
      report.blockedLinks.push(linkPath);
      return;
    }
    if (state === 'foreign-link' || state === 'broken-link') await this.files.removeFolderLink(linkPath);
    await this.files.createFolderLink(linkPath, root);
  }
}

/**
 * Reconciles the skills folder for the current settings and tells providers when skills changed. Failures are
 * reported in a notice rather than thrown: skills are never worth blocking startup or a settings save.
 */
export async function reconcileSkillsFolder(
  files: VaultFileAdapter,
  host: { readonly settings: SkillsFolderSettings; notifyAgentSkillsChanged(): Promise<void> },
  notify: (message: string) => void,
): Promise<SkillsFolderReport | null> {
  try {
    const report = await new ObssistantSkillsFolder(files).reconcile(host.settings);
    if (report.installed.length > 0 || report.updated.length > 0) await host.notifyAgentSkillsChanged();
    if (report.blockedLinks.length > 0) {
      notify(t('settings.skills.folder.blocked', { paths: report.blockedLinks.join(', '), root: report.root }));
    }
    return report;
  } catch (error) {
    notify(t('settings.skills.folder.failed', { message: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}
