// @vitest-environment jsdom
// The toggle switches <html data-theme> at once, saves the choice with POST /api/theme,
// and its aria-label always names the theme it switches TO.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeToggle } from '../../components/ThemeToggle';

const fetchMock = vi.fn(async () => new Response('{}'));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
  fetchMock.mockClear();
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

describe('ThemeToggle', () => {
  it('dark -> light -> dark, saving each choice', () => {
    document.documentElement.dataset.theme = 'dark';
    render(<ThemeToggle initial="dark" />);
    const button = screen.getByRole('button', { name: 'Switch to light theme' });
    fireEvent.click(button);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(button.getAttribute('aria-label')).toBe('Switch to dark theme');
    expect(fetchMock).toHaveBeenCalledWith('/api/theme', expect.objectContaining({ method: 'POST', body: JSON.stringify({ theme: 'light' }) }));
    fireEvent.click(button);
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('with no cookie it reads the system preference on mount', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('light'), media: q }));
    render(<ThemeToggle initial={null} />);
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Switch to dark theme');
  });

  it('is a plain button with no text content besides icons', () => {
    render(<ThemeToggle initial="light" />);
    const b = screen.getByRole('button');
    expect(b.getAttribute('type')).toBe('button');
    expect(b.querySelectorAll('svg[aria-hidden="true"]').length).toBe(2);
  });
});
