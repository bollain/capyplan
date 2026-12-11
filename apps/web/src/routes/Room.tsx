import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import { socket } from '../lib/socket';
import { RoomState, ServerMessage, EstimationMode } from '@capyplan/protocol';
import logo from '../assets/capyplan.png';
import RoomHeader from '../components/RoomHeader';
import Stage from '../components/Stage';
import ParticipantList from '../components/ParticipantList';
import RoomActions from '../components/RoomActions';
import DeckSelector from '../components/DeckSelector';
import YourVote from '../components/YourVote';
import InclinedBallot from '../components/InclinedBallot';
import JoinRoom from '../components/JoinRoom';
import Toast from '../components/Toast';
import { DEFAULT_DECK } from '../constants/decks';

function getOrCreateClientId(storageKey = 'capyplan_client_id'): string {
    let clientId = localStorage.getItem(storageKey);
    if (!clientId) {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) {
            clientId = crypto.randomUUID();
        } else {
            clientId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        }
        localStorage.setItem(storageKey, clientId);
    }
    return clientId;
}

export default function Room({ inclined = false }: { inclined?: boolean }) {
    const { roomId } = useParams<{ roomId: string }>();
    const location = useLocation();
    const navigate = useNavigate();
    // Try state first, then fallback to persisted name
    const [name, setName] = useState(location.state?.name || localStorage.getItem('capyplan_username') || '');
    const [isSpectator, setIsSpectator] = useState(location.state?.isSpectator || false);
    const [isJoined, setIsJoined] = useState(!!name);

    const [roomState, setRoomState] = useState<RoomState | null>(null);
    // Use ref to keep latest roomState accessible in stable callbacks
    const roomStateRef = useRef<RoomState | null>(null);

    useEffect(() => {
        roomStateRef.current = roomState;
    }, [roomState]);

    const [connectionError, setConnectionError] = useState<string | null>(null);

    const [reminderRoomId, setReminderRoomId] = useState<string>();
    const [showToast, setShowToast] = useState(false);
    const [toastMessage, setToastMessage] = useState<string>('');

    const handleSubmitEstimate = useCallback((payload: Record<string, unknown>) => {
        const state = roomStateRef.current;
        if (!state) return;
        socket.send({
            type: 'SUBMIT_ESTIMATE',
            itemId: 'TODO-ITEM-ID',
            estimationMode: state.estimationMode,
            payload
        });
    }, []); // Stable reference

    const handleRetractEstimate = useCallback(() => {
        socket.send({ type: 'RETRACT_VOTE' });
    }, []);

    // Connect and Join
    useEffect(() => {
        if (!roomId || (!inclined && (!isJoined || !name))) {
            return;
        }

        let mounted = true;
        if (connectionError) setConnectionError(null);

        const clientId = getOrCreateClientId(inclined ? `capyplan_inclined_${roomId}` : undefined);

        socket.connect();

        socket.waitForOpen()
            .then(() => {
                if (mounted) {
                    if (inclined) {
                        socket.send({
                            type: 'JOIN_ROOM',
                            roomId,
                            roomName: location.state?.roomName,
                            clientId,
                            isSpectator: false,
                            estimationMode: EstimationMode.INCLINED,
                        });
                        return;
                    }

                    let savedDeck: number[] | undefined;
                    try {
                        const stored = localStorage.getItem('capyplan_deck');
                        if (stored) {
                            const parsed = JSON.parse(stored);
                            if (Array.isArray(parsed) && parsed.every(val => typeof val === 'number')) {
                                savedDeck = parsed;
                            }
                        }
                    } catch (e) {
                        console.error('Failed to parse capyplan_deck', e);
                    }

                    socket.send({
                        type: 'JOIN_ROOM',
                        roomId,
                        roomName: location.state?.roomName, // Pass roomName if available
                        name,
                        clientId,
                        isSpectator,
                        estimationMode: location.state?.estimationMode,
                        deck: savedDeck
                    });
                }
            })
            .catch(err => {
                if (mounted) {
                    console.error('Connection failed:', err);
                    setConnectionError('Could not connect to server. Please check your network connection or firewall settings (Port 3001).');
                }
            });

        const cleanup = socket.subscribe((raw: unknown) => {
            const data = raw as ServerMessage;
            if (!mounted) return;
            if (data.type === 'ROOM_SNAPSHOT') {
                if (data.state.roomId !== roomId) return;
                setRoomState(data.state);
                const self = data.state.participants.find(participant => participant.id === data.state.selfId);
                if (data.state.inclined?.ownVote || data.state.inclined?.tally || self?.isSpectator) {
                    setReminderRoomId(undefined);
                }
            } else if (data.type === 'VOTE_REMINDER' && inclined && data.roomId === roomId) {
                if (data.status === 'received') setReminderRoomId(roomId);
                setToastMessage(data.status === 'received' ? 'The facilitator sent a reminder to vote.' : 'Reminder sent.');
                setShowToast(true);
            } else if (data.type === 'ROOM_EVENT') {
                if (data.event === 'REVEALED') {
                    const name = data.payload.userName;
                    const truncatedName = name.length > 20 ? name.substring(0, 20) + '...' : name;
                    setToastMessage(`${truncatedName} revealed the estimates!`);
                    setShowToast(true);
                }
            } else if (data.type === 'ERROR') {
                if (roomStateRef.current?.roomId === roomId) {
                    alert(`Error: ${data.message}`);
                } else {
                    setConnectionError(`Could not join this room. ${data.message}`);
                }
            }
        });

        return () => {
            mounted = false;
            cleanup();
            socket.send({ type: 'LEAVE_ROOM' });
        };

        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [roomId, inclined, name, isJoined, navigate, location.state?.roomName, isSpectator]); // Re-run if joined status changes

    if (connectionError) {
        return (
            <div className="container connection-error-container">
                <h2 className="connection-error-title">Connection Error</h2>
                <p>{connectionError}</p>
                <button
                    onClick={() => window.location.reload()}
                    className="connection-error-retry"
                >
                    Retry Connection
                </button>
            </div>
        );
    }

    if (!inclined && !isJoined) {
        return (
            <JoinRoom
                roomId={roomId!}
                startName={name}
                onJoin={(newName, spectator) => {
                    localStorage.setItem('capyplan_username', newName);
                    setName(newName);
                    setIsSpectator(spectator);
                    setIsJoined(true);
                }}
            />
        );
    }

    if (!roomState) {
        return (
            <div className="container loading-container">
                <div className="loading-content">
                    <img src={logo} alt="CapyPlan Logo" className="loading-logo" />
                    <h2 className="loading-title">Capy is sniffing for your room...</h2>
                    <div className="loading-spinner"></div>
                </div>
            </div>
        );
    }

    const myClientId = inclined ? roomState.selfId : localStorage.getItem('capyplan_client_id');
    const isLeader = roomState.leaderId === myClientId;
    const currentUser = roomState.participants.find(p => p.id === myClientId);

    // Safety check for myClientId
    const myResult = (myClientId && roomState.results) ? (roomState.results[myClientId] as { score: number; stdDev?: number }) : null;
    const myEstimate = (myClientId && roomState.currentEstimates) ? (roomState.currentEstimates[myClientId] as { optimistic?: number; mostLikely?: number; pessimistic?: number; value?: number; }) : null;

    const voteCount = roomState.currentEstimates ? Object.keys(roomState.currentEstimates).length : 0;
    const totalParticipants = roomState.participants ? roomState.participants.filter(p => !p.isSpectator).length : 0;

    const handleShare = () => {
        navigator.clipboard.writeText(window.location.href);
        setToastMessage('Link copied to clipboard! 📋');
        setShowToast(true);
    };

    return (
        <>
            <Toast
                message={toastMessage}
                isVisible={showToast}
                onClose={() => setShowToast(false)}
            />
            <RoomHeader
                roomId={roomState.roomId}
                roomName={roomState.roomName}
                estimationMode={roomState.estimationMode}
                phase={roomState.phase}
                userName={inclined ? currentUser?.name : name}
                voteCount={voteCount}
                totalParticipants={totalParticipants}
                onInvite={handleShare}
                currentUser={currentUser}
                onUpdateParticipant={inclined ? undefined : (newName, newEmoji, newSpectator) => {
                    localStorage.setItem('capyplan_username', newName);
                    setName(newName);
                    setIsSpectator(newSpectator);
                    socket.send({ type: 'UPDATE_PARTICIPANT', name: newName, emoji: newEmoji, isSpectator: newSpectator });
                }}
            />
            <div className="container">
                <div className="room-layout-grid">
                    <main className="room-main-content">
                        {inclined ? (
                            <InclinedBallot
                                ballot={roomState.inclined}
                                totalParticipants={totalParticipants}
                                isFacilitator={isLeader}
                                isSpectator={!!currentUser?.isSpectator}
                                showReminder={reminderRoomId === roomId}
                                canRemind={roomState.participants.some(p => p.id !== myClientId && !p.isSpectator && p.connected !== false)}
                                onRemind={() => socket.send({ type: 'REQUEST_VOTE_REMINDER' })}
                                onVotingChange={canVote => socket.send({ type: 'UPDATE_PARTICIPANT', isSpectator: !canVote })}
                                onVote={choice => socket.send({ type: 'SUBMIT_INCLINED_VOTE', choice })}
                                onReveal={() => socket.send({ type: 'REQUEST_REVEAL', itemId: 'TODO' })}
                                onNextRound={() => socket.send({ type: 'REQUEST_NEXT_VOTE' })}
                            />
                        ) : <>
                            <Stage
                                phase={roomState.phase}
                                mode={roomState.estimationMode}
                                availableEstimates={roomState.availableEstimates}
                                results={roomState.results}
                                currentEstimates={roomState.currentEstimates}
                                participants={roomState.participants}
                                isSpectator={isSpectator}
                                onSubmitEstimate={handleSubmitEstimate}
                                onRetractEstimate={handleRetractEstimate}
                            />

                            <RoomActions
                                onReveal={() => socket.send({ type: 'REQUEST_REVEAL', itemId: 'TODO' })}
                                onNextItem={() => socket.send({ type: 'REQUEST_NEXT_VOTE' })}
                                phase={roomState.phase}
                                voteCount={voteCount}
                                totalParticipants={totalParticipants}
                                results={roomState.results}
                            />

                            {isLeader && (
                                <>
                                    <DeckSelector
                                        currentDeck={roomState.availableEstimates}
                                        onUpdateDeck={(availableEstimates) => {
                                            localStorage.setItem('capyplan_deck', JSON.stringify(availableEstimates));
                                            socket.send({ type: 'UPDATE_ROOM_SETTINGS', availableEstimates });
                                        }}
                                        currentMode={roomState.estimationMode}
                                        onUpdateMode={(estimationMode: EstimationMode) =>
                                            socket.send({ type: 'UPDATE_ROOM_SETTINGS', availableEstimates: roomState.availableEstimates || DEFAULT_DECK, estimationMode })
                                        }
                                    />
                                </>
                            )}
                        </>}
                    </main>

                    <aside>
                        <ParticipantList
                            participants={roomState.participants}
                            currentUserName={inclined ? currentUser?.name ?? '' : name}
                            leaderId={roomState.leaderId}
                            showVoteStatus={!inclined}
                            currentEstimates={roomState.currentEstimates}
                        />
                        {!inclined && <YourVote
                            result={myResult}
                            estimate={myEstimate}
                            phase={roomState.phase}
                            mode={roomState.estimationMode}
                        />}
                    </aside>
                </div>
            </div>
            <footer className="room-footer">
                Created in Vancouver, Canada 🇨🇦 by <a href="https://github.com/bollain" target="_blank" rel="noopener noreferrer">@bollain</a>
            </footer>
        </>
    );
}
