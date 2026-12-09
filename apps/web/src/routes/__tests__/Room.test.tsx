import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import Room from '../Room';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { socket } from '../../lib/socket';

// Mock socket using spyOn to ensure we touch the singleton instance
let socketListeners: ((data: unknown) => void)[] = [];

// Helper to simulate server messages
const emitToSocket = (data: unknown) => {
    socketListeners.forEach(l => l(data));
};

import { ThemeProvider } from '../../context/ThemeContext';

// Mock clipboard
Object.defineProperty(navigator, 'clipboard', {
    value: {
        writeText: vi.fn(),
    },
});

// Mock crypto.randomUUID
Object.defineProperty(globalThis, 'crypto', {
    value: {
        randomUUID: () => 'mock-client-id-123',
    },
});

// Mock localStorage
const localStorageMock = (function () {
    let store: Record<string, string> = {
        'capyplan_username': 'Alice'
    };
    return {
        getItem: vi.fn((key: string) => store[key] || null),
        setItem: vi.fn((key: string, value: string) => {
            store[key] = value.toString();
        }),
        clear: vi.fn(() => {
            store = {};
        }),
        removeItem: vi.fn((key: string) => {
            delete store[key];
        }),
    };
})();
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

describe('Room Page', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        socketListeners = [];
        localStorageMock.setItem('capyplan_username', 'Alice');
        localStorageMock.setItem('capyplan_client_id', 'mock-client-id-123');

        // Spy on socket methods
        vi.spyOn(socket, 'connect').mockImplementation(() => { });
        vi.spyOn(socket, 'waitForOpen').mockResolvedValue(undefined);
        vi.spyOn(socket, 'send').mockImplementation(() => { });
        vi.spyOn(socket, 'subscribe').mockImplementation((callback) => {
            socketListeners.push(callback);
            return () => {
                socketListeners = socketListeners.filter(l => l !== callback);
            };
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const renderRoom = (roomId = 'room-123') => {
        render(
            <ThemeProvider>
                <MemoryRouter initialEntries={[`/room/${roomId}`]}>
                    <Routes>
                        <Route path="/room/:roomId" element={<Room />} />
                    </Routes>
                </MemoryRouter>
            </ThemeProvider>
        );
    };

    it('connects and joins room on mount', async () => {
        renderRoom();

        expect(socket.connect).toHaveBeenCalled();
        // Wait for waitForOpen promise chain
        await act(async () => {
            await Promise.resolve();
        });

        expect(socket.send).toHaveBeenCalledWith(expect.objectContaining({
            type: 'JOIN_ROOM',
            roomId: 'room-123',
            name: 'Alice'
        }));
    });

    it('joins from an Inclined invite without sending the saved profile', async () => {
        localStorageMock.setItem('capyplan_inclined_panel-id', 'panel-credential');
        render(
            <ThemeProvider>
                <MemoryRouter initialEntries={['/inclined/panel-id']}>
                    <Routes>
                        <Route path="/inclined/:roomId" element={<Room inclined />} />
                    </Routes>
                </MemoryRouter>
            </ThemeProvider>
        );

        await act(async () => {
            await Promise.resolve();
        });
        expect(socket.send).toHaveBeenCalledWith({
            type: 'JOIN_ROOM',
            roomId: 'panel-id',
            roomName: undefined,
            clientId: 'panel-credential',
            isSpectator: false,
            estimationMode: 'INCLINED',
        });

        const state = {
            roomId: 'panel-id',
            phase: 'VOTING',
            estimationMode: 'INCLINED',
            leaderId: 'public-id',
            selfId: 'public-id',
            participants: [{ id: 'public-id', name: 'Waffle Capybara', connected: true }],
        };
        act(() => emitToSocket({ type: 'ROOM_SNAPSHOT', state }));
        expect(screen.getByRole('heading', { name: 'Cast your vote' })).toBeInTheDocument();
        expect(screen.getByText('Waffle Capybara')).toBeInTheDocument();
        expect(screen.getByText('Waffle Capybara (You)')).toBeInTheDocument();
        expect(screen.queryByText('Alice')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Reveal tally' })).toBeDisabled();

        fireEvent.click(screen.getByRole('button', { name: 'Inclined' }));
        expect(socket.send).toHaveBeenCalledWith({ type: 'SUBMIT_INCLINED_VOTE', choice: 'inclined' });
        act(() => emitToSocket({
            type: 'ROOM_SNAPSHOT',
            state: { ...state, inclined: { voteCount: 1, ownVote: 'inclined' } },
        }));
        expect(screen.getByRole('button', { name: 'Inclined', pressed: true })).toHaveClass('voting-card', 'selected');
        expect(screen.getByRole('button', { name: 'Not inclined', pressed: false })).toHaveClass('voting-card');
        expect(screen.getByText('1 of 1 voted')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Reveal tally' }));
        expect(socket.send).toHaveBeenCalledWith({ type: 'REQUEST_REVEAL', itemId: 'TODO' });

        act(() => emitToSocket({
            type: 'ROOM_SNAPSHOT',
            state: { ...state, phase: 'REVEALED', inclined: { voteCount: 1, tally: { inclined: 1, notInclined: 0, unanimous: true } } },
        }));
        const tally = within(screen.getByRole('status'));
        expect(tally.getByText('Unanimously inclined', { exact: false })).toBeInTheDocument();
        expect(tally.getByText('1 vote cast')).toBeInTheDocument();
        expect(tally.getByText('Inclined').parentElement).toHaveTextContent('Inclined1');
        expect(tally.getByText('Not inclined').parentElement).toHaveTextContent('Not inclined0');
        const voteSplit = tally.getByRole('progressbar', { name: 'Panel vote split' });
        expect(voteSplit).toHaveAttribute('aria-valuetext', '100% Inclined · 0% Not inclined');
        fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
        expect(socket.send).toHaveBeenCalledWith({ type: 'REQUEST_NEXT_VOTE' });
    });

    it('exits the loading screen when the server rejects the join', () => {
        renderRoom();

        act(() => emitToSocket({
            type: 'ERROR',
            code: 'ROOM_MODE_MISMATCH',
            message: 'Use the invite link for this room.',
        }));

        expect(screen.getByText('Could not join this room. Use the invite link for this room.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Retry Connection' })).toBeInTheDocument();
        expect(screen.queryByText('Capy is sniffing for your room...')).not.toBeInTheDocument();
    });

    it('displays loading state initially', () => {
        renderRoom();
        expect(screen.getByText('Capy is sniffing for your room...')).toBeInTheDocument();
    });

    it('renders room state after receiving snapshot', async () => {
        renderRoom();

        // Simulate server sending snapshot
        await act(async () => {
            emitToSocket({
                type: 'ROOM_SNAPSHOT',
                state: {
                    roomId: 'room-123',
                    roomName: 'Planning Poker',
                    phase: 'VOTING',
                    estimationMode: 'PERT',
                    leaderId: 'mock-client-id-123',
                    participants: [
                        { id: 'mock-client-id-123', name: 'Alice', connected: true, isSpectator: false }
                    ],
                    results: {},
                    currentEstimates: {},
                    availableEstimates: [1, 2, 3] // Must be numbers for PERT input? Or just to pass check
                }
            });
        });

        expect(screen.getByText('Planning Poker')).toBeInTheDocument();
        expect(screen.getByText('Alice (You)')).toBeInTheDocument();
        expect(screen.queryByText('Loading Room...')).not.toBeInTheDocument();
    });

    it('submits estimate when voting card is clicked', async () => {
        renderRoom();

        // Send snapshot first
        await act(async () => {
            emitToSocket({
                type: 'ROOM_SNAPSHOT',
                state: {
                    roomId: 'room-123',
                    roomName: 'Planning Poker',
                    phase: 'VOTING',
                    estimationMode: 'PERT',
                    leaderId: 'other-id',
                    participants: [
                        { id: 'mock-client-id-123', name: 'Alice', connected: true, isSpectator: false }
                    ],
                    results: {},
                    currentEstimates: {},
                    availableEstimates: [1, 2, 3, 5, 8]
                }
            });
        });

        // Use within() to scope clicks to specific rows
        // Note: PERT voting auto-submits when all inputs are filled

        const optimisticRow = screen.getByText('Optimistic').closest('.pert-row') as HTMLElement;
        fireEvent.click(within(optimisticRow).getByText('3'));

        const likelyRow = screen.getByText('Most Likely').closest('.pert-row') as HTMLElement;
        fireEvent.click(within(likelyRow).getByText('5'));

        const pessimisticRow = screen.getByText('Pessimistic').closest('.pert-row') as HTMLElement;
        fireEvent.click(within(pessimisticRow).getByText('8'));

        // Auto-submits when all 3 are selected

        expect(socket.send).toHaveBeenCalledWith(expect.objectContaining({
            type: 'SUBMIT_ESTIMATE',
            payload: {
                optimistic: 3,
                mostLikely: 5,
                pessimistic: 8
            }
        }));
    });
    it('allows reveal when all active participants have voted (ignoring spectators)', async () => {
        renderRoom();

        await act(async () => {
            emitToSocket({
                type: 'ROOM_SNAPSHOT',
                state: {
                    roomId: 'room-123',
                    roomName: 'Spectator Test',
                    phase: 'VOTING',
                    estimationMode: 'PERT',
                    leaderId: 'mock-client-id-123', // Alice is leader (current user)
                    participants: [
                        { id: 'mock-client-id-123', name: 'Alice', connected: true, isSpectator: false },
                        { id: 'bob-id', name: 'Bob', connected: true, isSpectator: true } // Spectator!
                    ],
                    results: {},
                    currentEstimates: {
                        'mock-client-id-123': { optimistic: 1, mostLikely: 2, pessimistic: 3 }
                    },
                    availableEstimates: [1, 2, 3]
                }
            });
        });

        // Alice has voted. Bob is spectator.
        // totalParticipants should only count NON-spectators.
        // So totalParticipants = 1 (Alice). voteCount = 1 (Alice).
        // allVoted = true.

        const button = screen.getByRole('button', { name: /Reveal All Estimates/i });
        expect(button).toBeInTheDocument();
        expect(button).toBeEnabled();
        expect(screen.getByText('⚡ Reveal All Estimates')).toBeInTheDocument();
    });

    it('allows reveal when at least one person has voted (partial)', async () => {
        renderRoom('room-partial');

        await act(async () => {
            emitToSocket({
                type: 'ROOM_SNAPSHOT',
                state: {
                    roomId: 'room-partial',
                    roomName: 'Partial Test',
                    phase: 'VOTING',
                    estimationMode: 'PERT',
                    leaderId: 'mock-client-id-123',
                    participants: [
                        { id: 'mock-client-id-123', name: 'Alice', connected: true },
                        { id: 'bob-id', name: 'Bob', connected: true }
                    ],
                    results: {},
                    currentEstimates: {
                        'mock-client-id-123': { optimistic: 1, mostLikely: 2, pessimistic: 3 }
                    },
                    availableEstimates: [1, 2, 3]
                }
            });
        });

        // Alice voted, Bob didn't. 
        // Button should be ENABLED but NOT "All Estimates"
        const button = screen.getByRole('button', { name: /Reveal Estimates/i });
        expect(button).toBeEnabled();
        expect(screen.getByText('Reveal Estimates (1/2)')).toBeInTheDocument();
        expect(screen.queryByText('⚡ Reveal All Estimates')).not.toBeInTheDocument();
    });

    it('sends retraction when vote is toggled off', async () => {
        renderRoom();

        // Simulate PERT vote being selected
        await act(async () => {
            emitToSocket({
                type: 'ROOM_SNAPSHOT',
                state: {
                    roomId: 'room-123',
                    roomName: 'Retract Test',
                    phase: 'VOTING',
                    estimationMode: 'PERT',
                    leaderId: 'mock-client-id-123',
                    participants: [{ id: 'mock-client-id-123', name: 'Alice', connected: true }],
                    results: {},
                    currentEstimates: {},
                    availableEstimates: [1, 2, 3]
                }
            });
        });

        // 1. Select a vote first
        const optimisticRow = screen.getByText('Optimistic').closest('.pert-row') as HTMLElement;
        const button = within(optimisticRow).getByText('2');
        fireEvent.click(button);

        // 2. Click it again to deselect (retract)
        fireEvent.click(button);

        // 3. Verify RETRACT_VOTE is sent
        expect(socket.send).toHaveBeenCalledWith(expect.objectContaining({
            type: 'RETRACT_VOTE'
        }));
    });
});
