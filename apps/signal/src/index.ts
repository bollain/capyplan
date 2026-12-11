import { createHash, randomInt } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
    ClientMessageSchema,
    ServerMessage,
    RoomState,
    EstimationMode,
    RoomPhase,
    ClientMessage,
    InclinedChoice
} from '@capyplan/protocol';
import { inclinedAliases, inclinedAvatars } from './inclinedConstants.js';
import { calculateEstimate, EstimationResult } from './logic.js';

// We put wss inside a function or just delay it. Since there's top-level logic, let's keep it global but allow configuring.
let wss: WebSocketServer | null = null;
let interval: ReturnType<typeof setInterval> | null = null;

export function startServer(port: number = 3001): WebSocketServer {
    if (wss) {
        return wss;
    }

    wss = new WebSocketServer({ port });
    console.log(`Signal server running on ws://localhost:${port}`);

    wss.on('connection', (ws) => {
        socketMap.set(ws, { ws, isAlive: true });

        ws.on('pong', () => {
            const state = socketMap.get(ws);
            if (state) state.isAlive = true;
        });

        ws.on('message', (data) => {
            try {
                const raw = JSON.parse(data.toString());
                const parseResult = ClientMessageSchema.safeParse(raw);

                if (!parseResult.success) {
                    sendError(ws, 'INVALID_ payload', parseResult.error.message);
                    return;
                }

                handleMessage(ws, parseResult.data);
            } catch {
                sendError(ws, 'PARSE_ERROR', 'Could not parse message JSON');
            }
        });

        ws.on('close', () => {
            handleSocketClose(ws);
        });
    });

    interval = setInterval(() => {
        for (const [ws, state] of socketMap.entries()) {
            if (ws.readyState !== WebSocket.OPEN) {
                handleSocketClose(ws);
                continue;
            }

            if (!state.isAlive) {
                handleSocketClose(ws);
                try { ws.terminate(); } catch { /* ignore */ }
                continue;
            }

            state.isAlive = false;

            try {
                ws.ping();
            } catch {
                handleSocketClose(ws);
                try { ws.terminate(); } catch { /* ignore */ }
            }
        }
    }, PING_INTERVAL_MS);

    wss.on('close', () => {
        if (interval) clearInterval(interval);
        wss = null;
        socketMap.clear();
        rooms.clear();
    });

    return wss;
}

// Extended types for server-side state
interface ServerParticipant {
    id: string; // Inclined uses a public identifier derived from the private client ID
    name: string;
    emoji?: string;
    isSpectator: boolean;
    connected: boolean;
    lastSeen: number;
    disconnectTimeout?: NodeJS.Timeout;
}

interface ServerRoomState extends Omit<RoomState, 'participants'> {
    participants: ServerParticipant[];
    activeSockets: Set<WebSocket>;
    lastVoteReminderAt?: number;
    inclinedVotes?: Map<string, InclinedChoice>;
    inclinedTally?: NonNullable<RoomState['inclined']>['tally'];
}

// In-memory store: RoomID -> ServerRoomState
const rooms = new Map<string, ServerRoomState>();

// Map Socket -> { roomId, userId } for easy cleanup on disconnect
// userId here refers to the stable clientId
interface SocketState {
    roomId?: string;
    userId?: string; // clientId
    ws: WebSocket;
    isAlive: boolean;
}

export const socketMap = new Map<WebSocket, SocketState>();

const GRACE_PERIOD_MS = 60000; // 60 seconds
const PING_INTERVAL_MS = 30000; // 30 seconds

// Start server if this is the main module
if (import.meta.url === `file://${process.argv[1]}`) {
    startServer(3001);
}

// Removed top-level setup which is now in startServer

function assignAvatar(participants: ServerParticipant[]): string {
    const used = new Set(participants.map(participant => participant.emoji));
    const available = inclinedAvatars.filter(emoji => !used.has(emoji));
    const pool = available.length ? available : inclinedAvatars;
    return pool[randomInt(pool.length)];
}

function assignAlias(participants: ServerParticipant[]): string {
    const used = new Set(participants.map(participant => participant.name));
    const available = inclinedAliases.filter(alias => !used.has(alias));
    if (available.length) return available[randomInt(available.length)];

    let number = 2;
    while (used.has(`Cosmic Capybara ${number}`)) number++;
    return `Cosmic Capybara ${number}`;
}

function handleMessage(ws: WebSocket, message: ClientMessage) {
    const socketState = socketMap.get(ws);
    if (!socketState) return;

    switch (message.type) {
        case 'JOIN_ROOM': {
            const { roomId, roomName, name, emoji, clientId, isSpectator, estimationMode, deck } = message;

            let room = rooms.get(roomId);
            const mode = room?.estimationMode ?? estimationMode ?? EstimationMode.PERT;
            const inclined = mode === EstimationMode.INCLINED;

            if (inclined !== (estimationMode === EstimationMode.INCLINED)) {
                sendError(ws, 'ROOM_MODE_MISMATCH', 'Use the invite link for this room.');
                return;
            }
            if (!inclined && name === undefined) {
                sendError(ws, 'NAME_REQUIRED', 'A name is required to join this room.');
                return;
            }

            const participantId = inclined
                ? createHash('sha256').update(JSON.stringify([roomId, clientId])).digest('hex')
                : clientId;

            if (!room) {
                // Create new room
                room = {
                    roomId,
                    roomName: roomName, // Store optional roomName
                    leaderId: participantId,
                    participants: [],
                    activeSockets: new Set(),
                    phase: RoomPhase.VOTING,
                    estimationMode: mode,
                    availableEstimates: inclined ? undefined : deck,
                };
                rooms.set(roomId, room);
            }

            if (socketState.roomId && (socketState.roomId !== roomId || socketState.userId !== participantId)) {
                handleLeaveRoom(ws);
            }
            room.activeSockets.add(ws);

            // Check if participant exists (reconnection)
            const existingParticipant = room.participants.find(p => p.id === participantId);

            if (existingParticipant) {
                // Reconnect
                existingParticipant.connected = true;
                if (!inclined && name !== undefined) {
                    existingParticipant.name = name;
                    if (emoji !== undefined) existingParticipant.emoji = emoji;
                }
                existingParticipant.lastSeen = Date.now();

                // Cancel pending removal if any
                if (existingParticipant.disconnectTimeout) {
                    clearTimeout(existingParticipant.disconnectTimeout);
                    existingParticipant.disconnectTimeout = undefined;
                }
            } else {
                // New Join
                room.participants.push({
                    id: participantId,
                    name: inclined ? assignAlias(room.participants) : name ?? '',
                    emoji: inclined ? assignAvatar(room.participants) : emoji,
                    isSpectator: isSpectator || (inclined && room.leaderId === participantId),
                    connected: true,
                    lastSeen: Date.now()
                });
            }

            // Ensure there is a leader (if leader left and came back, or room was empty)
            // If the room had no connected participants (but might have disconnected ones), 
            // valid to ensure leaderId points to someone.
            // If current leader is gone/removed, we might've already reassigned in disconnect logic.
            // But if this is a fresh room, init logic handled it.

            // Map socket to this clientId
            socketState.roomId = roomId;
            socketState.userId = participantId;

            // Handle duplicate connections: If there was another socket for this clientId, 
            // it will be handled when that socket closes, or we could force close it here.
            // For "last wins", we just update our map. The old socket might send a disconnect event,
            // so we need to be careful not to remove the user if they are actually connected on a new socket.
            // We can prevent the disconnect logic from removing the user by checking connection state.

            sendSnapshotTo(ws, roomId);
            // Broadcast full snapshot to everyone but this ws so they see the new active participant
            broadcastSnapshot(roomId, ws);
            break;
        }
        case 'LEAVE_ROOM':
            handleLeaveRoom(ws);
            break;

        case 'SUBMIT_ESTIMATE': {
            const { payload } = message;
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (!room || room.estimationMode === EstimationMode.INCLINED) return;

            const participant = room.participants.find(p => p.id === socketState.userId);
            if (!participant) return;

            if (!room.currentEstimates) {
                room.currentEstimates = {};
            }
            room.currentEstimates[participant.id] = payload;

            console.log(`Stored estimate for ${participant.name} ${JSON.stringify(payload)}`);
            broadcastSnapshot(socketState.roomId);
            break;
        }

        case 'SUBMIT_INCLINED_VOTE': {
            if (!socketState.roomId || !socketState.userId) return;
            const room = rooms.get(socketState.roomId);
            if (room?.estimationMode !== EstimationMode.INCLINED || room.phase !== RoomPhase.VOTING) return;
            const participant = room.participants.find(p => p.id === socketState.userId);
            if (!participant || participant.isSpectator) return;

            room.inclinedVotes ??= new Map();
            if (room.inclinedVotes.get(participant.id) === message.choice) return;
            const isFirstVote = !room.inclinedVotes.has(participant.id);
            room.inclinedVotes.set(participant.id, message.choice);
            if (isFirstVote) broadcastSnapshot(room.roomId);
            else {
                // An updated selection has no effect on the room's shared progress.
                for (const participantSocket of room.activeSockets) {
                    if (socketMap.get(participantSocket)?.userId === participant.id) {
                        sendSnapshotTo(participantSocket, room.roomId);
                    }
                }
            }
            break;
        }

        case 'RETRACT_VOTE': {
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (!room || room.estimationMode === EstimationMode.INCLINED) return;

            const participant = room.participants.find(p => p.id === socketState.userId);
            if (!participant) return;

            if (room.currentEstimates && room.currentEstimates[participant.id]) {
                delete room.currentEstimates[participant.id];
                console.log(`Retracted estimate for ${participant.name}`);
                broadcastSnapshot(socketState.roomId);
            }
            break;
        }

        case 'REQUEST_REVEAL': {
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (!room) return;
            if (room.estimationMode === EstimationMode.INCLINED) {
                if (room.leaderId !== socketState.userId) {
                    sendError(ws, 'FORBIDDEN', 'Only the facilitator can reveal the tally.');
                    return;
                }
                if (room.phase !== RoomPhase.VOTING || !room.inclinedVotes?.size) return;

                const tally = { inclined: 0, notInclined: 0 };
                for (const choice of room.inclinedVotes.values()) tally[choice]++;
                const eligibleVoters = room.participants.filter(participant => !participant.isSpectator).length;
                room.inclinedTally = { ...tally, unanimous: tally.inclined === eligibleVoters && tally.notInclined === 0 };
                room.phase = RoomPhase.REVEALED;
                broadcastSnapshot(room.roomId);
                break;
            }
            console.log(`Reveal requested by ${socketState.userId}`);
            console.log(`Leader is ${room.leaderId}`);
            console.log(`Current phase is ${room.phase}`);

            console.log(`Reveal requested by ${socketState.userId}`);
            console.log(`Leader is ${room.leaderId}`);
            console.log(`Current phase is ${room.phase}`);

            // Permission check removed: Any participant can reveal

            room.phase = RoomPhase.REVEALED;

            // Calculate results
            if (room.currentEstimates) {
                const results: Record<string, EstimationResult> = {};
                for (const [userId, payload] of Object.entries(room.currentEstimates)) {
                    try {
                        results[userId] = calculateEstimate(room.estimationMode, payload);
                    } catch (e) {
                        console.error('Error calculating estimate', e);
                    }
                }
                room.results = results;
            }

            broadcastSnapshot(socketState.roomId);

            // Broadcast Who Revealed Event
            const revealer = room.participants.find(p => p.id === socketState.userId);
            if (revealer) {
                broadcastEvent(socketState.roomId, 'REVEALED', { userName: revealer.name });
            }
            break;
        }

        case 'REQUEST_VOTE_REMINDER': {
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (room?.estimationMode !== EstimationMode.INCLINED || room.phase !== RoomPhase.VOTING) return;
            if (room.leaderId !== socketState.userId) {
                sendError(ws, 'FORBIDDEN', 'Only the facilitator can send a vote reminder.');
                return;
            }

            const now = Date.now();
            if (room.lastVoteReminderAt !== undefined && now - room.lastVoteReminderAt < 15_000) return;

            const pendingVoters = new Set(room.participants.filter(participant =>
                participant.connected && !participant.isSpectator && participant.id !== room.leaderId &&
                !room.inclinedVotes?.has(participant.id)
            ).map(participant => participant.id));
            const recipients = [...room.activeSockets].filter(peer => {
                const state = socketMap.get(peer);
                return peer.readyState === WebSocket.OPEN && state?.roomId === room.roomId &&
                    state.userId !== undefined && pendingVoters.has(state.userId);
            });
            if (!recipients.length) return;

            room.lastVoteReminderAt = now;
            const event: ServerMessage = { type: 'VOTE_REMINDER', roomId: room.roomId, status: 'received' };
            const payload = JSON.stringify(event);
            for (const peer of recipients) peer.send(payload);
            ws.send(JSON.stringify({ ...event, status: 'sent' }));
            break;
        }

        case 'REQUEST_NEXT_VOTE': {
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (!room) return;
            if (room.estimationMode === EstimationMode.INCLINED) {
                if (room.leaderId !== socketState.userId) {
                    sendError(ws, 'FORBIDDEN', 'Only the facilitator can start a new round.');
                    return;
                }
                if (room.phase !== RoomPhase.REVEALED) return;

                room.inclinedVotes = undefined;
                room.inclinedTally = undefined;
                room.phase = RoomPhase.VOTING;
                broadcastSnapshot(room.roomId);
                break;
            }

            // Permission check removed: Any participant can request next item
            room.phase = RoomPhase.VOTING;
            room.currentEstimates = undefined;
            room.results = undefined;
            broadcastSnapshot(socketState.roomId);
            break;
        }

        case 'UPDATE_ROOM_SETTINGS': {
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (!room) return;

            if (room.estimationMode === EstimationMode.INCLINED || message.estimationMode === EstimationMode.INCLINED) {
                sendError(ws, 'ROOM_MODE_LOCKED', 'Inclined is selected when creating a room.');
                return;
            }

            // Verify sender is leader
            if (room.leaderId !== socketState.userId) {
                sendError(ws, 'FORBIDDEN', 'Only leader can update settings');
                return;
            }

            room.availableEstimates = message.availableEstimates;
            if (message.estimationMode) {
                room.estimationMode = message.estimationMode;
            }
            
            // Core Logic: Automatically reset voting rounds if rules change
            room.phase = RoomPhase.VOTING;
            room.currentEstimates = undefined;
            broadcastSnapshot(socketState.roomId);
            break;
        }

        case 'UPDATE_PARTICIPANT': {
            if (!socketState.roomId) return;
            const room = rooms.get(socketState.roomId);
            if (!room) return;

            const participant = room.participants.find(p => p.id === socketState.userId);
            if (!participant) return;

            if (room.estimationMode === EstimationMode.INCLINED) {
                if (room.leaderId !== participant.id || room.phase !== RoomPhase.VOTING ||
                    message.isSpectator === undefined || message.isSpectator === participant.isSpectator) return;

                participant.isSpectator = message.isSpectator;
                if (participant.isSpectator) room.inclinedVotes?.delete(participant.id);
                broadcastSnapshot(room.roomId);
                break;
            }

            if (message.name !== undefined) participant.name = message.name;
            if (message.emoji !== undefined) participant.emoji = message.emoji;
            if (message.isSpectator !== undefined) participant.isSpectator = message.isSpectator;

            broadcastSnapshot(socketState.roomId);
            break;
        }
    }
}

function handleLeaveRoom(ws: WebSocket) {
    const state = socketMap.get(ws);
    if (!state || !state.roomId || !state.userId) return;

    const room = rooms.get(state.roomId);
    if (!room) return;

    const participant = room.participants.find(p => p.id === state.userId);
    if (!participant) return;

    // Check if there are other active sockets for this user in this room
    let hasOtherConnections = false;
    for (const [otherWs, otherState] of socketMap.entries()) {
        if (otherWs !== ws &&
            otherState.roomId === state.roomId &&
            otherState.userId === state.userId &&
            otherWs.readyState === WebSocket.OPEN) {
            hasOtherConnections = true;
            break;
        }
    }

    if (hasOtherConnections) {
        // User is still connected on another tab/device.
        // Do NOT mark as disconnected or start grace period.
        // Just clear this socket's association.
        state.roomId = undefined;
        state.userId = undefined;
        room.activeSockets.delete(ws);
        return;
    }

    // Capture values for the closure
    const roomId = state.roomId;
    const userId = state.userId;

    // Logical leave - treat as disconnect for now, or immediate removal?
    // If explicit LEAVE_ROOM, maybe we should remove immediately?
    // Or just mark disconnected? 
    // Usually LEAVE_ROOM means user navigated away.
    // Let's use the same graceful logic for now to allow undo (e.g. accidental nav),
    // OR we can decide LEAVE_ROOM = immediate exit.
    // Given the issues with StrictMode (mount/unmount), graceful is safer for now.

    participant.connected = false;
    participant.lastSeen = Date.now();

    broadcastSnapshot(roomId);

    // Start Grace Period
    if (participant.disconnectTimeout) clearTimeout(participant.disconnectTimeout);

    participant.disconnectTimeout = setTimeout(() => {
        cleanupParticipant(roomId, userId);
    }, GRACE_PERIOD_MS);

    // Clear state on socket so we know it's not "in" the room anymore?
    // If we clear it, RECONNECT (JOIN_ROOM) works fine because it sets it again.
    state.roomId = undefined;
    state.userId = undefined;
    room.activeSockets.delete(ws);
}

function handleSocketClose(ws: WebSocket) {
    const state = socketMap.get(ws);
    if (state?.roomId && state?.userId) {
        // Trigger leave logic
        // We need to re-fetch state/logic inside handleLeaveRoom logic essentially,
        // but since we stand to lose the Map entry, we have to run logic first.

        // Reuse logic but ensure we delete map entry at end
        handleLeaveRoom(ws);
    }
    socketMap.delete(ws);
}

function cleanupParticipant(roomId: string, userId: string) {
    const room = rooms.get(roomId);
    if (!room) return;

    const participant = room.participants.find(p => p.id === userId);
    if (!participant || participant.connected) return; // Reconnected?

    room.participants = room.participants.filter(p => p.id !== userId);

    // Clean up current estimates/results
    if (room.currentEstimates) delete room.currentEstimates[userId];
    if (room.results) delete room.results[userId];
    if (room.phase === RoomPhase.VOTING) room.inclinedVotes?.delete(userId);

    if (room.participants.length === 0) {
        rooms.delete(roomId);
    } else {
        if (room.leaderId === userId) {
            const nextLeader = room.participants.find(p => p.connected) || room.participants[0];
            if (nextLeader) room.leaderId = nextLeader.id;
        }
        broadcastSnapshot(roomId);
    }
}

function getSafeRoomState(room: ServerRoomState, selfId?: string): RoomState {

    return {
        roomId: room.roomId,
        roomName: room.roomName,
        leaderId: room.leaderId,
        phase: room.phase,
        estimationMode: room.estimationMode,
        availableEstimates: room.availableEstimates,
        currentEstimates: room.currentEstimates,
        results: room.results,
        selfId,
        inclined: room.estimationMode === EstimationMode.INCLINED ? {
            voteCount: room.inclinedVotes?.size ?? 0,
            ownVote: selfId ? room.inclinedVotes?.get(selfId) : undefined,
            tally: room.inclinedTally,
        } : undefined,
        participants: room.participants.map(p => ({
            id: p.id,
            name: p.name,
            emoji: p.emoji,
            connected: p.connected,
            isSpectator: p.isSpectator,
        }))
    };
}

function sendSnapshotTo(ws: WebSocket, roomId: string) {
    const room = rooms.get(roomId);
    if (!room) return;

    const msg: ServerMessage = {
        type: 'ROOM_SNAPSHOT',
        state: getSafeRoomState(room, room.estimationMode === EstimationMode.INCLINED ? socketMap.get(ws)?.userId : undefined),
    };

    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
    }
}

function broadcastSnapshot(roomId: string, excludeWs?: WebSocket) {
    const room = rooms.get(roomId);
    if (!room) return;

    const msg: ServerMessage = {
        type: 'ROOM_SNAPSHOT',
        state: getSafeRoomState(room)
    };

    const payload = JSON.stringify(msg);

    // Optimized broadcast: Only loop over sockets known to be in this room
    for (const ws of room.activeSockets) {
        if (ws !== excludeWs && ws.readyState === WebSocket.OPEN) {
            if (room.estimationMode === EstimationMode.INCLINED) {
                sendSnapshotTo(ws, roomId);
            } else {
                ws.send(payload);
            }
        }
    }
}

function sendError(ws: WebSocket, code: string, message: string) {
    const msg: ServerMessage = { type: 'ERROR', code, message };
    ws.send(JSON.stringify(msg));
}

function broadcastEvent(roomId: string, event: 'REVEALED', payload: { userName: string }) {
    const msg: ServerMessage = {
        type: 'ROOM_EVENT',
        event,
        payload
    };
    const data = JSON.stringify(msg);

    const room = rooms.get(roomId);
    if (!room) return;

    for (const ws of room.activeSockets) {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(data);
        }
    }
}
