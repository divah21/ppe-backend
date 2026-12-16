import { QueryTypes, type Transaction } from 'sequelize';
import type { z } from 'zod';
import type { AuthContext } from '../../core/auth';
import { sequelize } from '../../core/db';
import { notFound } from '../../core/errors';
import { likeTerm, pageWindow } from '../../core/http';
import type { Hooks } from './agent';
import type { conversationListQuery, MessageInput } from './schemas';
import { answer } from './service';

type Conversation = { id: string; title: string; createdAt: Date; updatedAt: Date };
const CONVERSATION = `id, title, created_at AS "createdAt", updated_at AS "updatedAt"`;

const select = <T extends object>(sql: string, replacements: Record<string, unknown>, transaction?: Transaction) =>
  sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction });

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

const OWN = `user_id = :userId AND deleted_at IS NULL`;
const OWN_C = `c.user_id = :userId AND c.deleted_at IS NULL`;
const found = <T>(row: T | undefined) => {
  if (!row) throw notFound('Conversation');
  return row;
};

/** 404s unless the conversation is the person's own and not deleted. */
export const ownConversation = async (auth: AuthContext, id: string) =>
  found((await select<Conversation>(`SELECT ${CONVERSATION} FROM ai_conversations WHERE id = :id AND ${OWN}`, { id, userId: auth.userId }))[0]);

/** The person's own chats, newest first; q matches titles and the questions asked. */
export const listConversations = async (auth: AuthContext, query: z.infer<typeof conversationListQuery>) => {
  const search = query.q
    ? ` AND (c.title ILIKE :like OR EXISTS (SELECT 1 FROM ai_messages m WHERE m.conversation_id = c.id AND m.role = 'user'
          AND to_tsvector('english', m.content) @@ websearch_to_tsquery('english', :q)))`
    : '';
  const rows = await select<Conversation & { total: string }>(
    `SELECT c.id, c.title, c.created_at AS "createdAt", c.updated_at AS "updatedAt", COUNT(*) OVER () AS total
     FROM ai_conversations c WHERE ${OWN_C}${search}
     ORDER BY c.updated_at DESC LIMIT :limit OFFSET :offset`,
    { userId: auth.userId, q: query.q ?? null, like: query.q ? likeTerm(query.q) : null, ...pageWindow(query) }
  );
  return { rows: rows.map(({ total: _, ...c }) => c), total: Number(rows[0]?.total ?? 0) };
};

export const getConversation = async (auth: AuthContext, id: string) => {
  const [conversation, messages] = await Promise.all([
    ownConversation(auth, id),
    select(
      `SELECT m.id, m.role, m.content, m.steps, m.sources, m.complete, m.created_at AS "createdAt"
       FROM ai_messages m JOIN ai_conversations c ON c.id = m.conversation_id AND ${OWN_C}
       WHERE m.conversation_id = :id ORDER BY m.seq`,
      { id, userId: auth.userId }
    ),
  ]);
  return { ...conversation, messages };
};

export const renameConversation = async (auth: AuthContext, id: string, title: string) =>
  found(
    (await select<Conversation>(`UPDATE ai_conversations SET title = :title WHERE id = :id AND ${OWN} RETURNING ${CONVERSATION}`, { id, title, userId: auth.userId }))[0]
  );

/** Hidden from the person; kept so usage and audit stay complete. */
export const deleteConversation = async (auth: AuthContext, id: string) => {
  found((await select(`UPDATE ai_conversations SET deleted_at = NOW() WHERE id = :id AND ${OWN} RETURNING id`, { id, userId: auth.userId }))[0]);
};

/** The last turns, for the model; questions and answers are saved in pairs */
const historyOf = (auth: AuthContext, conversationId: string) =>
  select<{ role: 'user' | 'assistant'; content: string }>(
    `SELECT role, content FROM (
       SELECT m.role, m.content, m.seq FROM ai_messages m
       JOIN ai_conversations c ON c.id = m.conversation_id AND ${OWN_C}
       WHERE m.conversation_id = :conversationId ORDER BY m.seq DESC LIMIT :limit
     ) recent ORDER BY seq`,
    { conversationId, userId: auth.userId, limit: HISTORY_TURNS * 2 }
  );

export type Emit = (event: string, data: unknown) => void;

/**
 * Asks Abi in a conversation, starting one when there is no id, and streams progress through emit.
 * The question and its answer are saved together once the answer is written, so a refused,
 * failed or stopped question leaves nothing behind. The caller has checked the conversation is the person's.
 */
export const sendMessage = async (auth: AuthContext, conversationId: string | null, input: MessageInput, emit: Emit, signal?: AbortSignal) => {
  const history = conversationId ? await historyOf(auth, conversationId) : [];
  const hooks: Hooks = {
    step: (label) => emit('step', { label }),
    text: (delta) => emit('delta', { text: delta }),
    reset: () => emit('reset', {}),
  };
  const result = await answer(auth, [...history, { role: 'user', content: input.content }], { page: input.page, hooks, signal });

  const saved = await sequelize.transaction(async (transaction) => {
    const [conversation] = conversationId
      ? await select<Conversation>(`UPDATE ai_conversations SET updated_at = NOW() WHERE id = :id RETURNING ${CONVERSATION}`, { id: conversationId }, transaction)
      : await select<Conversation>(
          `INSERT INTO ai_conversations (user_id, title) VALUES (:userId, :title) RETURNING ${CONVERSATION}`,
          { userId: auth.userId, title: titleFor(input.content) },
          transaction
        );
    const rows = await select<{ id: string; role: string }>(
      `INSERT INTO ai_messages (conversation_id, role, content, steps, sources, model, complete, prompt_versions)
       VALUES (:id, 'user', :question, '[]', '[]', NULL, TRUE, NULL),
              (:id, 'assistant', :content, CAST(:steps AS jsonb), CAST(:sources AS jsonb), :model, :complete, CAST(:prompts AS jsonb))
       RETURNING id, role`,
      {
        id: conversation!.id,
        question: input.content,
        content: result.text,
        steps: JSON.stringify(result.steps),
        sources: JSON.stringify(result.sources),
        model: result.model,
        complete: result.complete,
        prompts: JSON.stringify(result.prompts),
      },
      transaction
    );
    return { conversation: conversation!, messageId: rows.find((r) => r.role === 'assistant')!.id };
  });

  emit('conversation', saved.conversation);
  emit('done', { messageId: saved.messageId, text: result.text, steps: result.steps, sources: result.sources, complete: result.complete });
  return { conversationId: saved.conversation.id, steps: result.steps };
};
