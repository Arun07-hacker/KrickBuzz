import { useAuth } from '../context/AuthContext.jsx';

function getInitials(name) {
  if (!name) return 'F';
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return String(name).slice(0, 2).toUpperCase();
}

export default function LeaderboardTab({ leaderboard, loading, error, onRetry }) {
  const { user } = useAuth();

  if (loading) {
    return (
      <div className="panel" aria-busy="true">
        <div className="skeleton-line lg w-60" />
        <div className="skeleton-line w-80" />
        <div className="skeleton-line w-80" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="panel error-panel" role="alert">
        <p>{error}</p>
        <button type="button" className="btn-secondary btn-sm" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="panel-header">
        <h2>Live leaderboard</h2>
        <span className="pill-subtle">Updates after every over</span>
      </div>

      {!leaderboard || leaderboard.length === 0 ? (
        <div className="empty-state">
          <p>No predictions scored yet. Place a prediction to appear on the board.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="lb-table">
            <thead>
              <tr>
                <th scope="col">Rank</th>
                <th scope="col">Player</th>
                <th scope="col">Pts</th>
                <th scope="col">Exact</th>
                <th scope="col">Adj</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {leaderboard.map((row) => {
                const isMe = user && row.userId === user.id;
                const podiumClass =
                  row.rank === 1
                    ? 'rank-gold'
                    : row.rank === 2
                      ? 'rank-silver'
                      : row.rank === 3
                        ? 'rank-bronze'
                        : '';
                return (
                  <tr key={row.userId} className={`lb-row ${podiumClass} ${isMe ? 'lb-me' : ''}`}>
                    <td>
                      <span className={`rank-badge ${podiumClass}`}>#{row.rank}</span>
                    </td>
                    <td>
                      <span className="lb-player">
                        <span className="row-avatar" aria-hidden="true">
                          {getInitials(row.name)}
                        </span>
                        <span className="lb-name">{row.name}</span>
                        {isMe && <span className="you-chip">You</span>}
                      </span>
                    </td>
                    <td>
                      <strong className="lb-pts">{row.points}</strong>
                    </td>
                    <td>{row.correct}</td>
                    <td>{row.partial ?? 0}</td>
                    <td>{row.total}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
