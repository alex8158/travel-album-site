import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { useAuth, authFetch } from '../contexts/AuthContext';

export default function LoginPage() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const { login } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      await login(username, password);

      const returnTo = searchParams.get('returnTo');
      if (returnTo) {
        // Check if returnTo matches /trips/:id pattern
        const tripMatch = returnTo.match(/^\/trips\/([^/]+)$/);
        if (tripMatch) {
          const tripId = tripMatch[1];
          try {
            const res = await authFetch(`/api/trips/${tripId}`);
            if (res.ok) {
              const tripData = await res.json();
              // Re-read user from localStorage since login just set it
              const storedToken = localStorage.getItem('auth_token');
              let currentUserId = '';
              let currentRole = '';
              if (storedToken) {
                try {
                  const payload = JSON.parse(atob(storedToken.split('.')[1]));
                  currentUserId = payload.userId || '';
                  currentRole = payload.role || '';
                } catch {
                  // ignore
                }
              }
              if (currentRole === 'admin' || tripData.userId === currentUserId) {
                navigate(`/my/trips/${tripId}`, { replace: true });
              } else {
                navigate(returnTo, { replace: true });
              }
            } else {
              // API check failed, go back to returnTo
              navigate(returnTo, { replace: true });
            }
          } catch {
            // API check failure → redirect back to returnTo path
            navigate(returnTo, { replace: true });
          }
        } else {
          navigate(returnTo, { replace: true });
        }
      } else {
        navigate('/', { replace: true });
      }
    } catch (err: unknown) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'ACCOUNT_PENDING') {
        setError('账户正在等待管理员审批');
      } else if (code === 'ACCOUNT_DISABLED') {
        setError('账户已被禁用');
      } else if (code === 'INVALID_CREDENTIALS') {
        setError('用户名或密码错误');
      } else if (code === 'TOO_MANY_ATTEMPTS') {
        setError('登录失败次数过多，请稍后再试');
      } else {
        setError('登录失败，请稍后重试');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-card">
      <h1 style={{ fontSize: '1.4rem', marginBottom: '24px', textAlign: 'center' }}>登录</h1>

      {error && (
        <div role="alert" style={{ color: '#d32f2f', marginBottom: '16px', fontSize: '0.9rem', textAlign: 'center' }}>
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <div style={{ marginBottom: '16px' }}>
          <label htmlFor="username" style={{ display: 'block', marginBottom: '6px', fontSize: '0.9rem' }}>
            用户名
          </label>
          <input
            id="username"
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            autoComplete="username"
            className="form-input"
          />
        </div>

        <div style={{ marginBottom: '24px' }}>
          <label htmlFor="password" style={{ display: 'block', marginBottom: '6px', fontSize: '0.9rem' }}>
            密码
          </label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="current-password"
            className="form-input"
          />
        </div>

        <button
          type="submit"
          disabled={loading}
          className="btn-primary"
          style={{
            width: '100%',
            padding: '10px',
            fontSize: '1rem',
            opacity: loading ? 0.7 : 1,
            cursor: loading ? 'not-allowed' : 'pointer',
          }}
        >
          {loading ? '登录中...' : '登录'}
        </button>
      </form>

      <p style={{ marginTop: '16px', textAlign: 'center', fontSize: '0.9rem', color: '#666' }}>
        还没有账户？<Link to="/register">注册</Link>
      </p>
    </div>
  );
}
