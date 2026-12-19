import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

describe('App login', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('renders login form when no session exists', () => {
    render(<App />);
    expect(screen.getByRole('heading', { name: 'Staff Login' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('store id')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('email')).toBeInTheDocument();
  });

  it('shows error when login request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: 'nope' }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        })
      )
    );

    render(<App />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Sign in' })[0]!);

    await waitFor(() => {
      expect(screen.getByText('login failed')).toBeInTheDocument();
    });
  });
});

it('shows failed call actions to staff on replay and live delivery', async () => {
  class Socket {
    static current: Socket;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() { Socket.current = this; }
    close() {}
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('AudioContext', class {
    createOscillator() { return { frequency: {}, connect() {}, start() {}, stop() {} }; }
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    Response.json(url.includes('/events?')
      ? { events: [{ id: 12, eventType: 'CallFallbackFailed' }] }
      : { orders: [] })));
  localStorage.setItem('staff-ui-session', JSON.stringify({ storeId: 'store-1', token: 'test' }));
  try {
    render(<App />);
    Socket.current.onopen?.();
    expect(await screen.findByRole('alert')).toHaveTextContent('fallback message failed');
    fireEvent.click(screen.getByText('Dismiss'));
    expect(screen.queryByRole('alert')).toBeNull();
    Socket.current.onmessage?.({ data: JSON.stringify({
      store_id: 'store-1', event_id: 13, event_type: 'CallHandoffFailed'
    }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('staff transfer failed');
  } finally {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
