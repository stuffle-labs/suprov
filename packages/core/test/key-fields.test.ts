import { describe, expect, it } from 'vitest';
import { AuthField, diagnoseFailure, diagnoseSuccess, fieldProblems, fieldView, ProviderSpec, UpstreamError, validateExtraField } from '../src/index.js';

const vertex = ProviderSpec.parse({
  id: 'vx', displayName: 'Vertex (API key)', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/{project}/locations/{location}', apiStyle: 'openai',
  auth: { type: 'header', header: 'x-goog-api-key', extraFields: [
    { name: 'project', label: 'Project id', required: true, pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$', patternHint: '6–30 lowercase letters, digits or hyphens' },
    { name: 'location', required: false, default: 'global', options: ['global', 'us-central1'] },
  ] },
  freeTier: 'trial', family: { id: 'google', label: 'Google Gemini', surface: 'Vertex AI', summary: 'For GCP projects.' },
});

describe('catalogue extra fields', () => {
  it('validates required, pattern and options; a field with a default is optional', () => {
    expect(fieldView(vertex.auth.extraFields![1]!).required).toBe(false);
    expect(fieldProblems(vertex, {})).toEqual({ project: 'Project id is required' });
    expect(fieldProblems(vertex, { project: 'My_Project' }).project).toMatch(/doesn’t look right: 6–30 lowercase/);
    expect(fieldProblems(vertex, { project: 'my-project-1', location: 'mars' }).location).toMatch(/one of global, us-central1/);
    expect(fieldProblems(vertex, { project: 'my-project-1' })).toEqual({});
    expect(validateExtraField(fieldView(vertex.auth.extraFields![0]!), ' my-project-1 ')).toBeUndefined();
  });

  it('refuses unanchored or catastrophic patterns in the catalogue', () => {
    expect(AuthField.safeParse({ name: 'x', pattern: '[a-z]+' }).success).toBe(false);
    expect(AuthField.safeParse({ name: 'x', pattern: '^(a+)+$' }).success).toBe(false);
    expect(AuthField.safeParse({ name: 'x', pattern: '^[a-z]+$' }).success).toBe(true);
  });
});

describe('key test diagnosis', () => {
  it('tells auth, project, listing and quota failures apart', () => {
    expect(diagnoseFailure(vertex, new UpstreamError('upstream 400: API key not valid. Please pass a valid API key.', 'client', 400)).stage).toBe('auth');
    const project = diagnoseFailure(vertex, new UpstreamError('upstream 403: Vertex AI API has not been used in project 123 before or it is disabled', 'auth', 403));
    expect(project.stage).toBe('project');
    expect(project.hint).toMatch(/Project id/);
    expect(project.hint).toMatch(/Google Gemini surface/);
    expect(diagnoseFailure(vertex, new UpstreamError('upstream 404: not found', 'not_supported', 404)).stage).toBe('listing');
    expect(diagnoseFailure(vertex, new UpstreamError('upstream 402: insufficient credits', 'quota', 402)).stage).toBe('quota');
    expect(diagnoseSuccess(vertex, 0, false).stage).toBe('listing');
    expect(diagnoseSuccess(vertex, 5, false)).toMatchObject({ stage: 'ok' });
  });
});
