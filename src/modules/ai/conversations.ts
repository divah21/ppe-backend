import { QueryTypes, type Transaction } from 'sequelize';
import type { z } from 'zod';
import type { AuthContext } from '../../core/auth';
import { sequelize } from '../../core/db';
import { notFound } from '../../core/errors';
import { likeTerm, pageWindow } from '../../core/http';
import type { Hooks } from './agent';
import type { conversationListQuery, MessageInput } from './schemas';
import { answer } from './service';
import type { Source } from './sources';

type ConversationRow = { id: string; title: string; created_at: Date; updated_at: Date };
type MessageRow = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  steps: string[];
  sources: Source[];
  followups: string[];
  complete: boolean;
  feedback: number | null;
  created_at: Date;
};

const select = <T extends object>(sql: string, replacements: Record<string, unknown>, transaction?: Transaction) =>
  sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction });

const toConversation = (r: ConversationRow) => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at });
const toMessage = (m: MessageRow) => ({
  id: m.id,
  role: m.role,
  content: m.content,
  steps: m.steps,
  sources: m.sources,
  followups: m.followups,
  complete: m.complete,
  feedback: m.feedback,
  createdAt: m.created_at,
});

/** Turns kept as context for the model, as the old chat page did */
const HISTORY_TURNS = 10;

/** The first question, cut at a word near 60 characters; no model call, so it costs nothing. */
export const titleFor = (question: string) => {
  const line = question.replace(/\s+/g, ' ').trim();
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  const space = cut.lastIndexOf(' ');
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
};

const own = async (auth: AuthContext, id: string) => {
  const [row] = await select<ConversationRow>(
    `SELECT id, title, created_at, updated_at FROM ai_conversations WHERE id = :id AND user_id = :userId AND deleted_at IS NULL`,
    { id, userId: auth.userId }
  );
  if (!row) throw notFound('Conversation');
  return row;
};

/** The person's own chats, newest first; q searches titles and what was said. */
export const listConversations = async (auth: AuthContext, query: z.infer<typeof conversationListQuery>) => {
  const where = `c.user_id = :userId AND c.deleted_at IS NULL${
    query.q ? ` AND (c.title ILIKE :q OR EXISTS (SELECT 1 FROM ai_messages m WHERE m.conversation_id = c.id AND m.content ILIKE :q))` : ''
  }`;
  const { limit, offset } = pageWindow(query);
  const replacements = { userId: auth.userId, q: query.q ? likeTerm(query.q) : null, limit, offset };
  const [rows, [count]] = await Promise.all([
    select<ConversationRow>(
      `SELECT c.id, c.title, c.created_at, c.updated_at FROM ai_conversations c WHERE ${where} ORDER BY c.updated_at DESC LIMIT :limit OFFSET :offset`,
      replacements
    ),
    select<{ n: string }>(`SELECT COUNT(*) AS n FROM ai_conversations c WHERE ${where}`, replacements),
  ]);
  return { rows: rows.map(toConversation), total: Number(count?.n ?? 0) };
};

export const getConversation = async (auth: AuthContext, id: string) => {
  const conversation = await own(auth, id);
  const messages = await select<MessageRow>(
    `SELECT id, role, content, steps, sources, followups, complete, feedback, created_at FROM ai_messages WHERE conversation_id = :id ORDER BY created_at`,
    { id }
  );
  return { ...toConversation(conversation), messages: messages.map(toMessage) };
};

export const renameConversation = async (auth: AuthContext, id: string, title: string) => {
  await own(auth, id);
  await sequelize.query(`UPDATE ai_conversations SET title = :title WHERE id = :id`, { replacements: { id, title } });
  return toConversation(await own(auth, id));
};

/** Hidden from the person; kept so usage and audit stay complete. */
export const deleteConversation = async (auth: AuthContext, id: string) => {
  await own(auth, id);
  await sequelize.query(`UPDATE ai_conversations SET deleted_at = NOW() WHERE id = :id`, { replacements: { id } });
};

/** The last turns, for the model; questions and answers are saved in pairs */
const historyOf = (conversationId: string) =>
  select<{ role: 'user' | 'assistant'; content: string }>(
    `SELECT role, content FROM (
       SELECT role, content, created_at FROM ai_messages WHERE conversation_id = :conversationId ORDER BY created_at DESC LIMIT :limit
     ) recent ORDER BY created_at`,
    { conversationId, limit: HISTORY_TURNS * 2 }
  );

export type Emit = (event: 'conversation' | 'step' | 'delta' | 'reset' | 'sources' | 'done' | 'error', data: unknown) => void;

/**
 * Asks Abi in a conversation, starting one when there is no id, and streams progress through emit.
 * The question and its answer are saved together once the answer is written, so a refused,
 * failed or stopped question leaves nothing behind.
 */
export const sendMessage = async (auth: AuthContext, conversationId: string | null, input: MessageInput, emit: Emit, signal?: AbortSignal) => {
  const history = conversationId ? (await own(auth, conversationId), await historyOf(conversationId)) : [];
  const hooks: Hooks = {
    step: (label) => emit('step', { label }),
    text: (delta) => emit('delta', { text: delta }),
    reset: () => emit('reset', {}),
  };
  const result = await answer(auth, [...history, { role: 'user', content: input.content }], { page: input.page, hooks, signal });

  const saved = await sequelize.transaction(async (transaction) => {
    const [conversation] = conversationId
      ? await select<ConversationRow>(
          `UPDATE ai_conversations SET updated_at = NOW() WHERE id = :id RETURNING id, title, created_at, updated_at`,
          { id: conversationId },
          transaction
        )
      : await select<ConversationRow>(
          `INSERT INTO ai_conversations (user_id, title) VALUES (:userId, :title) RETURNING id, title, created_at, updated_at`,
          { userId: auth.userId, title: titleFor(input.content) },
          transaction
        );
    const id = conversation!.id;
    // The question is stamped a moment before the answer so the pair always reads in order
    await sequelize.query(
      `INSERT INTO ai_messages (conversation_id, role, content, created_at) VALUES (:id, 'user', :content, NOW() - INTERVAL '1 millisecond')`,
      { replacements: { id, content: input.content }, transaction }
    );
    const [message] = await select<{ id: string }>(
      `INSERT INTO ai_messages (conversation_id, role, content, steps, sources, model, complete)
       VALUES (:id, 'assistant', :content, CAST(:steps AS jsonb), CAST(:sources AS jsonb), :model, :complete) RETURNING id`,
      {
        id,
        content: result.text,
        steps: JSON.stringify(result.steps),
        sources: JSON.stringify(result.sources),
        model: result.model,
        complete: result.complete,
      },
      transaction
    );
    return { conversation: conversation!, messageId: message!.id };
  });

  emit('conversation', toConversation(saved.conversation));
  emit('sources', { sources: result.sources });
  emit('done', { messageId: saved.messageId, text: result.text, steps: result.steps, complete: result.complete });
  return { conversationId: saved.conversation.id, steps: result.steps };
};
