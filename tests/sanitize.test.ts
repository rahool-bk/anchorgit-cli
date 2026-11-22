import { describe, it, expect } from 'vitest';
import { sanitizeText, sanitize } from '../src/core/sanitize.js';

describe('Sanitize Module', () => {
  it('passes through safe architectural explanations untouched', () => {
    const safeText = 'Refactored auth token rotation to use Redis instead of memory store for multi-region scale.';
    const res = sanitizeText(safeText);
    expect(res.hadSecrets).toBe(false);
    expect(res.sanitized).toBe(safeText);
    expect(res.matches).toHaveLength(0);
  });

  it('redacts API key assignments', () => {
    const dummyKey = ['sk', 'test', '1234567890abcdef123456'].join('-');
    const text = `Updated config with api_key="${dummyKey}" for gateway`;
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).toContain('[REDACTED:');
    expect(res.sanitized).not.toContain(dummyKey);
  });

  it('redacts AWS access keys', () => {
    const dummyAwsKey = ['AKIA', 'DUMMYTESTEXAMPLE12'].join('');
    const text = `Connecting with ${dummyAwsKey}`;
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).toContain('[REDACTED:aws_access_key]');
    expect(res.sanitized).not.toContain(dummyAwsKey);
  });

  it('redacts GitHub and GitLab tokens', () => {
    // Exactly 36 alphanumeric characters after ghp_
    const dummyGithubToken = ['ghp', 'dummyTokenForTestingPurposes12345678'].join('_');
    const text = `Testing with token ${dummyGithubToken}`;
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).toContain('[REDACTED:github_token]');
    expect(res.sanitized).not.toContain(dummyGithubToken);
  });

  it('redacts Bearer tokens in Authorization headers', () => {
    const text = 'Using Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.token123';
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).toContain('[REDACTED:bearer_token]');
  });

  it('redacts database connection strings', () => {
    const text = 'Switched to postgres://user:supersecretpass@db.internal:5432/production';
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).toContain('[REDACTED:connection_string]');
    expect(res.sanitized).not.toContain('supersecretpass');
  });

  it('redacts URLs with embedded credentials', () => {
    const text = 'Synced with https://admin:password123@api.customer.com/v1';
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).toContain('[REDACTED:');
    expect(res.sanitized).not.toContain('password123');
  });

  it('detects high-entropy random secrets', () => {
    // 32-character random alphanumeric string with high Shannon entropy
    const highEntropy = 'qZ9#mK2$vL8!pX4@wY7&rT1*';
    const text = `Temporary session secret: ${highEntropy}`;
    const res = sanitizeText(text);
    expect(res.hadSecrets).toBe(true);
    expect(res.sanitized).not.toContain(highEntropy);
  });

  it('convenience sanitize() returns clean string', () => {
    const dummyStripeKey = ['sk', 'test', 'dummyTokenForTestingPurposes123'].join('_');
    const text = `Normal description with stripe ${dummyStripeKey}`;
    const cleaned = sanitize(text);
    expect(cleaned).toContain('[REDACTED:');
    expect(cleaned).not.toContain(dummyStripeKey);
  });
});
