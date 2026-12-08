import { InclinedChoice, RoomState } from '@capyplan/protocol';
import VotingCard from './VotingCard';

interface Props {
    ballot?: RoomState['inclined'];
    totalParticipants: number;
    isFacilitator: boolean;
    isSpectator: boolean;
    onVote: (choice: InclinedChoice) => void;
    onReveal: () => void;
    onNextRound: () => void;
}

export default function InclinedBallot({ ballot, totalParticipants, isFacilitator, isSpectator, onVote, onReveal, onNextRound }: Props) {
    const { voteCount = 0, ownVote, tally } = ballot ?? {};

    const totalVotes = tally ? tally.inclined + tally.notInclined : 0;
    const inclinedPercent = totalVotes && tally ? (100 * tally.inclined / totalVotes) : 0;
    const splitDescription = totalVotes
        ? `${Number(inclinedPercent.toFixed(1))}% Inclined · ${Number((100 - inclinedPercent).toFixed(1))}% Not inclined`
        : 'No votes cast';

    return (
        <section className={tally ? 'card inclined-results-card' : 'card'} aria-labelledby="inclined-ballot-heading">
            <h2 id="inclined-ballot-heading">{tally ? 'Panel tally' : 'Cast your vote'}</h2>
            {tally ? (
                <>
                    <div className="inclined-results" role="status">
                        <p className="inclined-results-total">{totalVotes} {totalVotes === 1 ? 'vote' : 'votes'} cast</p>
                        <div className="stat-footer">
                            <div className="stat-block center">
                                <span className="stat-label">Inclined</span>
                                <span className="stat-value-large">{tally.inclined}</span>
                            </div>
                            <div className="stat-block center">
                                <span className="stat-label">Not inclined</span>
                                <span className="stat-value-large">{tally.notInclined}</span>
                            </div>
                        </div>
                        <div className="inclined-results-bar has-tooltip" data-tooltip={splitDescription}>
                            <progress
                                className="inclined-results-split"
                                aria-label="Panel vote split"
                                aria-valuetext={splitDescription}
                                tabIndex={0}
                                max={totalVotes || 1}
                                value={tally.inclined}
                            />
                        </div>
                    </div>
                    {isFacilitator && (
                        <div className="room-actions-row">
                            <button type="button" className="btn-prominent" onClick={onNextRound}>Start a new round</button>
                        </div>
                    )}
                </>
            ) : (
                <>
                    <p role="status">{voteCount} of {totalParticipants} voted</p>
                    {!isSpectator && (
                        <div className="card-grid justify-center inclined-vote-grid" role="group" aria-label="Your private vote">
                            <VotingCard value="Inclined" isSelected={ownVote === 'inclined'} onClick={() => onVote('inclined')} />
                            <VotingCard value="Not inclined" isSelected={ownVote === 'notInclined'} onClick={() => onVote('notInclined')} />
                        </div>
                    )}
                    {isFacilitator && (
                        <div className="room-actions-row">
                            <button
                                type="button"
                                disabled={!voteCount}
                                className={!voteCount ? 'btn-waiting' : voteCount === totalParticipants ? 'btn-prominent-std' : undefined}
                                onClick={onReveal}
                            >
                                Reveal tally
                            </button>
                        </div>
                    )}
                </>
            )}
        </section>
    );
}
