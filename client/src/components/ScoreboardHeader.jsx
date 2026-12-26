import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getBallChip } from '../utils/ballFormat.js';
import PressureMeter from './PressureMeter.jsx';
import PushToggle from './PushToggle.jsx';

const STATUS_LABEL = {
  connected: 'Live',
  reconnecting: 'Reconnecting',
  offline: 'Offline'
};

export default function ScoreboardHeader({
  matches,
  activeMatchId,
  onSelectMatch,
  match,
  recentBalls,
  wsStatus,
  online,
  replayGap = null,
  theme,
  onToggleTheme,
  user,
  onLogout
}) {
  const scorecard = match?.scorecard;
  const teams = match?.teams;
  const activeInnings = scorecard?.innings ?? match?.currentInnings ?? 1;
  const battingTeam =
    activeInnings === 2 ? teams?.innings2Team || teams?.teamB : teams?.innings1Team || teams?.teamA;
  const bowlingTeam =
    activeInnings === 2 ? teams?.innings1Team || teams?.teamA : teams?.innings2Team || teams?.teamB;

  const badgeKey = !online ? 'offline' : wsStatus;
  const lastBall = recentBalls.length > 0 ? recentBalls[recentBalls.length - 1] : null;
  const eventKind = lastBall
    ? lastBall.wicket || lastBall.isWicket
      ? 'wicket'
      : lastBall.runsBat === 6
        ? 'six'
        : lastBall.runsBat === 4
          ? 'four'
          : null
    : null;
  const eventLabel =
    eventKind === 'wicket' ? 'WICKET!' : eventKind === 'six' ? 'SIX!' : eventKind === 'four' ? 'FOUR!' : null;

  const prevMatchIdRef = useRef(activeMatchId);
  const prevLastSeqRef = useRef(lastBall?.seq ?? null);
  const [flashSeq, setFlashSeq] = useState(null);

  useEffect(() => {
    const nextSeq = lastBall?.seq ?? null;

    if (prevMatchIdRef.current !== activeMatchId) {
      prevMatchIdRef.current = activeMatchId;
      prevLastSeqRef.current = nextSeq;
      setFlashSeq(null);
      return;
    }

    if (nextSeq === null) {
      prevLastSeqRef.current = null;
      return;
    }

    // Absorb initial hydration without triggering shake/flash animations.
    if (prevLastSeqRef.current === null) {
      prevLastSeqRef.current = nextSeq;
      return;
    }

    if (nextSeq > prevLastSeqRef.current) {
      prevLastSeqRef.current = nextSeq;
      if (eventKind) {
        setFlashSeq(nextSeq);
      } else {
        setFlashSeq(null);
      }
    }
  }, [activeMatchId, lastBall?.seq, eventKind]);

  const isNewHeroEvent = Boolean(eventKind && lastBall && flashSeq === lastBall.seq);

  const teamInitials = (name, fallback = 'TM') => {
    if (!name) return fallback;
    const words = String(name).trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    return String(name).slice(0, 2).toUpperCase();
  };

  return (
    <header className="scoreboard-header">
      <div className="topbar">
        <div className="brand-group">
          <Link to="/" className="brand">
            <span className="brand-mark" aria-hidden="true">
              <span className="brand-dot" />
            </span>
            <span>Krikbuzz <span className="brand-accent">Live</span></span>
          </Link>
          <span
            className={`conn-badge conn-${badgeKey}`}
            role="status"
            aria-label={`Connection status: ${STATUS_LABEL[badgeKey] || 'Offline'}`}
          >
            <span className="conn-dot" aria-hidden="true" />
            {STATUS_LABEL[badgeKey] || 'Offline'}
          </span>
        </div>

        <div className="topbar-actions">
          <PushToggle matchId={activeMatchId} />
          <button
            type="button"
            className="icon-btn"
            onClick={onToggleTheme}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          >
            {theme === 'dark' ? '☀' : '☾'}
          </button>

          {user ? (
            <div className="user-pill">
              <span className="user-avatar" aria-hidden="true">
                {teamInitials(user.name, 'U')}
              </span>
              <span className="user-name">{user.name}</span>
              <button type="button" className="btn-ghost btn-sm" onClick={onLogout}>
                Logout
              </button>
            </div>
          ) : (
            <Link to="/login" className="btn-primary btn-sm">
              Login
            </Link>
          )}
        </div>
      </div>

      {matches.length > 1 && (
        <div className="match-switcher" role="group" aria-label="Select match">
          {matches.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`match-pill ${m.id === activeMatchId ? 'active' : ''}`}
              onClick={() => onSelectMatch(m.id)}
              aria-pressed={m.id === activeMatchId}
            >
              <span>{m.teams?.teamAShort} vs {m.teams?.teamBShort}</span>
              <span className={`pill-status ${m.status}`}>{m.status}</span>
            </button>
          ))}
        </div>
      )}

      {!online && (
        <div className="offline-banner" role="alert">
          You are offline — showing the last cached scorecard.
        </div>
      )}

      {replayGap && (
        <div className="replay-gap-banner" role="alert">
          {replayGap.message ||
            `Complete replay is unavailable. Earliest retained sequence: #${replayGap.earliestAvailableSeq}.`}
        </div>
      )}

      {match && scorecard ? (
        <div className={`score-card ${isNewHeroEvent ? `hero-flash-${eventKind}` : ''}`}>
          <div className="score-main-row">
            <div className="score-hero-left">
              <p className="match-meta">
                <span className="team-crest" aria-hidden="true">
                  {match.teams?.teamAShort || teamInitials(match.teams?.teamA)}
                </span>
                <span>{match.teams?.teamA} vs {match.teams?.teamB}</span>
                <span className="team-crest alt" aria-hidden="true">
                  {match.teams?.teamBShort || teamInitials(match.teams?.teamB)}
                </span>
                <span className="meta-sep">·</span>
                <span>T{match.format}</span>
                <span className="meta-sep">·</span>
                <span className={`status-text ${match.status === 'live' ? 'is-live' : ''}`}>
                  {match.status?.toUpperCase()}
                </span>
                {match.cycle > 1 ? ` · Cycle ${match.cycle}` : ''}
              </p>
              <div className="score-line">
                <span className="batting-team">{battingTeam}</span>
                <span
                  key={`${scorecard.innings}-${scorecard.runs}-${scorecard.wickets}`}
                  className="score-big score-pop"
                >
                  {scorecard.runs}/{scorecard.wickets}
                </span>
                <span className="score-overs">({scorecard.overs})</span>
                {eventLabel && (
                  <span key={`evt-${lastBall.seq}`} className={`hero-event-pill evt-${eventKind}`}>
                    {eventLabel}
                  </span>
                )}
              </div>
              <p className="score-sub">
                Innings {activeInnings} · CRR <strong>{scorecard.runRate}</strong>
                {scorecard.target !== null && scorecard.target !== undefined && (
                  <>
                    {' '}· Target <strong>{scorecard.target}</strong>
                  </>
                )}
                {scorecard.requiredRunRate !== null && scorecard.requiredRunRate !== undefined && (
                  <>
                    {' '}· RRR <strong>{scorecard.requiredRunRate}</strong>
                  </>
                )}
              </p>
              {match.resultText && <p className="result-banner">{match.resultText}</p>}
            </div>

            {scorecard.innings1 && activeInnings === 2 && (
              <div className="inn1-chip">
                <span>1st Inn</span>
                <strong>
                  {scorecard.innings1.runs}/{scorecard.innings1.wickets}
                </strong>
                <span>({scorecard.innings1.overs})</span>
              </div>
            )}
          </div>

          <div className="mini-figures">
            <div className="mini-col">
              <span className="mini-label">Batting</span>
              {scorecard.currentBatters && scorecard.currentBatters.length > 0 ? (
                scorecard.currentBatters.map((b) => (
                  <span key={b.name} className="mini-item">
                    {b.name} <strong>{b.runs}</strong>({b.balls})
                  </span>
                ))
              ) : (
                <span className="mini-muted">Waiting for first ball</span>
              )}
            </div>

            <div className="mini-col">
              <span className="mini-label">Bowling</span>
              {scorecard.currentBowler ? (
                (() => {
                  const bw = scorecard.bowlers?.find((x) => x.name === scorecard.currentBowler);
                  return (
                    <span className="mini-item">
                      {scorecard.currentBowler}{' '}
                      {bw ? (
                        <strong>
                          {bw.wickets}/{bw.runs} ({bw.overs})
                        </strong>
                      ) : null}
                    </span>
                  );
                })()
              ) : (
                <span className="mini-muted">—</span>
              )}
            </div>
          </div>

          {recentBalls.length > 0 && (
            <div className="over-strip" aria-label="Recent deliveries">
              <span className="strip-label">Recent</span>
              <div className="chip-row">
                {recentBalls.slice(-10).map((b) => {
                  const chip = getBallChip(b);
                  return (
                    <span
                      key={b.seq}
                      className={`ball-chip chip-${chip.kind}`}
                      title={`Seq ${b.seq}: ${b.over}.${b.ballInOver}`}
                    >
                      {chip.label}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          <PressureMeter
            scorecard={scorecard}
            formatOvers={match.format}
            battingTeamName={battingTeam}
            bowlingTeamName={bowlingTeam}
          />
        </div>
      ) : (
        <div className="score-card skeleton-block" aria-busy="true">
          <div className="skeleton-line w-60" />
          <div className="skeleton-line lg w-40" />
          <div className="skeleton-line w-80" />
        </div>
      )}
    </header>
  );
}
