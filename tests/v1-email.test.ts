import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { PASSWORD, app, createFixtures } from './helpers';

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const transporter = require('../helpers/mailer_transport.js');
/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const mail = require('../helpers/email_helper');
const { escapeHtml } = mail;

const fx = createFixtures();
afterAll(() => fx.cleanup());
afterEach(() => vi.restoreAllMocks());

describe('v1 notification emails', () => {
  it('escapeHtml encodes markup and tolerates empty values', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(escapeHtml(undefined)).toBe('');
  });

  it('sends the typed rejection reason and names as text, not HTML', async () => {
    const { section } = await fx.org();
    const employee = await fx.employee(section.id, { firstName: '<b>Eve</b>', email: `${fx.tag}@example.test` });
    const admin = await fx.user('admin');
    const req = await fx.make('Request', { status: 'pending', employeeId: employee.id, requestedById: admin.id });
    const sent = vi.spyOn(transporter, 'sendMail').mockResolvedValue({ messageId: 'test' });

    const login = await request(app).post('/api/v1/auth/login').send({ username: admin.username, password: PASSWORD });
    const res = await request(app)
      .put(`/api/v1/requests/${req.id}/reject`)
      .set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .send({ rejectionReason: '<a href="https://evil.test">Re-submit here</a>' });

    expect(res.status).toBe(200);
    expect(sent).toHaveBeenCalledTimes(1);
    const { html, to } = sent.mock.calls[0]![0] as { html: string; to: string };
    expect(to).toBe(`${fx.tag}@example.test`);
    expect(html).not.toContain('<a href="https://evil.test">');
    expect(html).toContain('&lt;a href=&quot;https://evil.test&quot;&gt;');
    expect(html).toContain('&lt;b&gt;Eve&lt;/b&gt;');
  });
});

describe('plain email layout', () => {
  const ppeRequest = {
    id: 'abc-123',
    requestNumber: 'ABC123',
    createdAt: new Date('2026-12-04T10:00:00Z'),
    items: [{ name: 'Hard hat', quantity: 1, size: null }],
  };
  const employee = { firstName: 'Tendai', lastName: 'Moyo', worksNumber: 'PPM-1', department: 'PROCESSING', section: 'PROCESSING' };
  const hod = { firstName: 'Rudo', lastName: 'Makoni', email: 'hod@example.test' };

  const captured = async (send: () => Promise<unknown>) => {
    const sent = vi.spyOn(transporter, 'sendMail').mockResolvedValue({ messageId: 'test' });
    await send();
    expect(sent).toHaveBeenCalledTimes(1);
    return sent.mock.calls[0]![0] as { html: string; text: string; subject: string };
  };

  it('sends a light, single-column HTML part with no decoration', async () => {
    const { html, subject } = await captured(() => mail.sendRequestSubmittedToHOD(ppeRequest, employee, hod));
    expect(html).toContain('max-width: 600px');
    expect(html).not.toMatch(/gradient|box-shadow|🛡|⚠|🚨|📋/);
    expect(subject).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('links to the v2 request page and repeats the link as text', async () => {
    const { html } = await captured(() => mail.sendRequestApprovedToStores(ppeRequest, employee, hod, ['stores@example.test']));
    const url = `${mail.FRONTEND_URL}/v2/requests/abc-123`;
    expect(html.split(`href="${url}"`).length - 1).toBe(2);
    expect(html).toContain(`>${url}</a>`);
  });

  it('adds a text/plain part with the same content', async () => {
    const { text } = await captured(() => mail.sendRequestSubmittedToHOD(ppeRequest, employee, hod));
    expect(text).toContain('PPE request for approval');
    expect(text).toContain('Hello Rudo Makoni,');
    expect(text).toContain('Works number | PPM-1');
    expect(text).toContain('Hard hat | 1 | N/A');
    expect(text).toContain(`Review request (${mail.FRONTEND_URL}/v2/requests/abc-123)`);
    expect(text).not.toMatch(/<[a-z]/i);
  });

  it('shows a temporary password exactly as set, in both parts', async () => {
    const { html, text } = await captured(() =>
      mail.sendPasswordResetEmail({ firstName: 'Ann', lastName: 'Lee', email: 'ann@example.test', username: 'alee' }, 'Pa<ss>&w0rd')
    );
    expect(html).toContain('Pa&lt;ss&gt;&amp;w0rd');
    expect(text).toContain('Temporary password | Pa<ss>&w0rd');
  });

  it('sends a set-password link with its expiry and a contact, escaping what it is given', async () => {
    const url = `${mail.FRONTEND_URL}/v2/set-password#token=abc`;
    const { html, text, subject } = await captured(() =>
      mail.sendPasswordLinkEmail('invite', {
        to: 'ann@example.test',
        name: '<b>Ann</b>',
        username: 'alee',
        url,
        expiresAt: new Date('2026-12-07T10:00:00Z'),
        contact: 'Rudo Makoni (admin@example.test)',
      })
    );
    expect(subject).toBe('Set up your PPE System account');
    expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
    expect(text).toContain(`Set your password (${url})`);
    expect(text).toContain('Username | alee');
    expect(text).toMatch(/Link expires \| .*2026/);
    expect(text).toContain('contact Rudo Makoni (admin@example.test)');
  });

  it('decodes escaped values in the text part without reintroducing markup', () => {
    expect(mail.htmlToText('<p>O&#39;Neil &amp; Co &lt;b&gt;</p><p>Next</p>')).toBe("O'Neil & Co <b>\nNext");
  });
});
