// G-12: the login and register pages show the specific message for the server's `{ error: { code } }` body.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../contexts/AuthContext';
import LoginPage from './LoginPage';
import RegisterPage from './RegisterPage';

function reply(status: number, body: unknown) {
  return vi.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body } as Response);
}
function renderPage(page: 'login' | 'register') {
  return render(
    <MemoryRouter>
      <AuthProvider>{page === 'login' ? <LoginPage /> : <RegisterPage />}</AuthProvider>
    </MemoryRouter>,
  );
}
async function submitLogin() {
  fireEvent.change(document.querySelector('#username')!, { target: { value: 'alice' } });
  fireEvent.change(document.querySelector('#password')!, { target: { value: 'secret12' } });
  fireEvent.click(document.querySelector('button[type=submit]')!);
}

describe('LoginPage error messages (G-12)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [403, 'ACCOUNT_PENDING', '账户正在等待管理员审批'],
    [403, 'ACCOUNT_DISABLED', '账户已被禁用'],
    [401, 'INVALID_CREDENTIALS', '用户名或密码错误'],
    [429, 'TOO_MANY_ATTEMPTS', '登录失败次数过多，请稍后再试'],
  ])('%i %s shows the specific message', async (status, code, text) => {
    vi.stubGlobal('fetch', reply(status, { error: { code, message: 'server text' } }));
    renderPage('login');
    await submitLogin();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(text));
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it('an unknown error still shows the generic message', async () => {
    vi.stubGlobal('fetch', reply(500, { error: { code: 'INTERNAL_ERROR', message: 'x' } }));
    renderPage('login');
    await submitLogin();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('登录失败，请稍后重试'));
  });
});

describe('RegisterPage error messages (G-12)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('409 USERNAME_TAKEN shows 用户名已被占用', async () => {
    vi.stubGlobal('fetch', reply(409, { error: { code: 'USERNAME_TAKEN', message: '用户名已被占用' } }));
    renderPage('register');
    fireEvent.change(document.querySelector('#username')!, { target: { value: 'admin' } });
    fireEvent.change(document.querySelector('#password')!, { target: { value: 'secret12' } });
    fireEvent.change(document.querySelector('#confirmPassword')!, { target: { value: 'secret12' } });
    fireEvent.click(document.querySelector('button[type=submit]')!);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('用户名已被占用'));
  });
});
