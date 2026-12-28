import { isBotChat, isBotRecord } from '@/core/bots/botChat';
import { renderBotInstructions } from '@/core/prompt/botPrompt';
import { renderProjectMemberInstructions } from '@/core/prompt/projectPrompt';
import type { Conversation, ProjectReader } from '@/core/types';

/**
 * Member instructions for the conversation's live project, or its Bot's identity when the project is a Bot;
 * otherwise none. Main turns resolve them each turn; a side chat renders its parent's once at start, since its
 * ephemeral session cannot change prompt.
 */
export function resolveSessionInstructions(
  projects: Pick<ProjectReader, 'get'>,
  conversation: Partial<Pick<Conversation, 'projectId' | 'title' | 'isArchived'>> | null | undefined,
): string | undefined {
  const project = projects.get(conversation?.projectId);
  if (!project) return undefined;
  if (isBotRecord(project)) {
    const chat = conversation && conversation.title !== undefined
      ? { title: conversation.title, projectId: conversation.projectId, isArchived: conversation.isArchived }
      : null;
    return renderBotInstructions(project, { isBotChat: isBotChat(chat, project) });
  }
  return renderProjectMemberInstructions(project);
}
