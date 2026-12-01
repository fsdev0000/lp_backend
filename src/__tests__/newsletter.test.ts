import { describe, it, expect, afterAll, jest } from '@jest/globals';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { newsletterRouter, validateNewsletterEmail } from '../api/routes/newsletter';

const prisma = new PrismaClient();
const createdTestEmails: string[] = [];

const app = express();
app.use(express.json());
app.use('/api/newsletter', newsletterRouter);

describe('Newsletter Subscription API', () => {
  jest.setTimeout(15000);

  afterAll(async () => {
    try {
      if (createdTestEmails.length > 0) {
        await prisma.newsletterSubscriber.deleteMany({
          where: { email: { in: createdTestEmails } },
        });
      }
    } catch {
      // Ignore cleanup failures in offline test runs
    } finally {
      await prisma.$disconnect();
    }
  });

  describe('Email Validator Helper', () => {
    it('should reject null or undefined email', () => {
      expect(validateNewsletterEmail(undefined).valid).toBe(false);
      expect(validateNewsletterEmail(null).valid).toBe(false);
    });

    it('should reject empty or whitespace-only email', () => {
      expect(validateNewsletterEmail('').valid).toBe(false);
      expect(validateNewsletterEmail('   ').valid).toBe(false);
    });

    it('should reject invalid email formats', () => {
      expect(validateNewsletterEmail('not-an-email').valid).toBe(false);
      expect(validateNewsletterEmail('john@').valid).toBe(false);
      expect(validateNewsletterEmail('@domain.com').valid).toBe(false);
      expect(validateNewsletterEmail('john@domain').valid).toBe(false);
    });

    it('should accept valid email formats and sanitize input', () => {
      const res = validateNewsletterEmail('  FOUNDER@Company.Com  ');
      expect(res.valid).toBe(true);
      expect(res.email).toBe('founder@company.com');
    });
  });

  describe('POST /api/newsletter/subscribe', () => {
    it('should return 400 for empty request payload', async () => {
      const res = await request(app)
        .post('/api/newsletter/subscribe')
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Please enter your email address.');
    });

    it('should return 400 for invalid email format', async () => {
      const res = await request(app)
        .post('/api/newsletter/subscribe')
        .send({ email: 'invalid-email-address' });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Please enter a valid email address');
    });

    it('should process a valid email subscription successfully', async () => {
      const testEmail = `test.founder.${Date.now()}@leadersperformance.ae`;
      createdTestEmails.push(testEmail);
      const res = await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: testEmail, consent: true });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.alreadySubscribed).toBe(false);
      expect(res.body.message).toContain('Thank you for subscribing');
    });

    it('should reject test/dummy domains like example.com', async () => {
      const res = await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: 'fake.user@example.com', consent: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Placeholder and test domains (such as example.com) are not accepted');
    });

    it('should reject disposable/temporary email addresses', async () => {
      const res = await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: 'spammer@mailinator.com', consent: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Disposable or temporary email');
    });

    it('should catch common domain typos and suggest correction', async () => {
      const res = await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: 'founder@gmial.com', consent: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Did you mean founder@gmail.com');
      expect(res.body.suggestion).toBe('founder@gmail.com');
    });

    it('should handle duplicate subscription gracefully without erroring out', async () => {
      const duplicateEmail = `duplicate.${Date.now()}@leadersperformance.ae`;
      createdTestEmails.push(duplicateEmail);

      // Initial subscription
      const res1 = await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: duplicateEmail, consent: true });
      expect(res1.status).toBe(200);
      expect(res1.body.alreadySubscribed).toBe(false);

      // Duplicate subscription
      const res2 = await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: duplicateEmail, consent: true });
      expect(res2.status).toBe(200);
      expect(res2.body.success).toBe(true);
      expect(res2.body.alreadySubscribed).toBe(true);
      expect(res2.body.message).toContain('already subscribed');
    });
  });

  describe('Unsubscribe API', () => {
    it('should process unsubscribe request successfully', async () => {
      const unsubEmail = `unsub.${Date.now()}@leadersperformance.ae`;
      createdTestEmails.push(unsubEmail);

      // First subscribe
      await request(app)
        .post('/api/newsletter/subscribe')
        .set('x-test-rate-limit', 'bypass')
        .send({ email: unsubEmail, consent: true });

      // A bare email no longer unsubscribes (anyone could unsubscribe anyone): only the subscriber's own token does
      const byEmail = await request(app)
        .post('/api/newsletter/unsubscribe')
        .send({ email: unsubEmail });
      expect(byEmail.status).toBe(400);

      // Then unsubscribe with the token from the subscriber's emails
      const subscriber = await prisma.newsletterSubscriber.findUnique({ where: { email: unsubEmail } });
      expect(subscriber?.unsubscribeToken).toBeTruthy();
      const res = await request(app)
        .post('/api/newsletter/unsubscribe')
        .send({ token: subscriber?.unsubscribeToken });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toContain('unsubscribed');
    });
  });

  describe('Welcome Email Template', () => {
    it('should verify welcome newsletter HTML template exists and contains required tags', () => {
      const templatePath = path.join(__dirname, '../../templates/welcome-newsletter.html');
      expect(fs.existsSync(templatePath)).toBe(true);

      const content = fs.readFileSync(templatePath, 'utf8');
      expect(content).toContain('The Founder Performance Newsletter');
      expect(content).toContain('{{unsubscribe_url}}');
      expect(content).toContain('Leaders Performance Management Consultancies');
    });
  });
});
