import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { ServerMessage } from '@capyplan/protocol';
import { startServer, socketMap } from '../index'; // Import the exposed WS server and state

type RoomSnapshotMessage = Extract<ServerMessage, { type: 'ROOM_SNAPSHOT' }>;

// We need to test the websocket map cleanup logic

describe('Signal Server Integration', () => {
    let serverUrl: string;
    let testServer: import('ws').WebSocketServer | null = null;

    beforeAll(async () => {
        // Start the signal server on a random port for testing
        testServer = startServer(0);

        await new Promise<void>((resolve) => {
            testServer?.on('listening', () => {
                const port = (testServer?.address() as AddressInfo).port;
                serverUrl = `ws://localhost:${port}`;
                resolve();
            });
        });
    });

    afterAll(() => {
        if (testServer) {
            testServer.close();
        }
    });

    it('cleans up sockets on disconnect without memory leaks', async () => {
        // Connect and disconnect 100 times to see if it survives
        for (let i = 0; i < 100; i++) {
            const ws = new WebSocket(serverUrl);
            await new Promise(resolve => ws.on('open', resolve));
            ws.close();
            await new Promise(resolve => ws.on('close', resolve));
        }
        // Wait a tiny bit for the server to process the final disconnect event
        await new Promise(resolve => setTimeout(resolve, 50));

        // Assert socketMap size is 0
        expect(socketMap.size).toBe(0);
    });

    it('assigns distinct Inclined aliases and preserves identity on reconnect', async () => {
        const host = new WebSocket(serverUrl);
        const guest = new WebSocket(serverUrl);
        const connect = (ws: WebSocket) => new Promise(resolve => ws.once('open', resolve));
        const join = (ws: WebSocket, clientId: string) => {
            const snapshot = new Promise<RoomSnapshotMessage>(resolve => {
                ws.once('message', data => resolve(JSON.parse(data.toString())));
            });
            ws.send(JSON.stringify({
                type: 'JOIN_ROOM',
                roomId: 'inclined-panel',
                clientId,
                isSpectator: false,
                estimationMode: 'INCLINED',
            }));
            return snapshot;
        };

        try {
            await Promise.all([connect(host), connect(guest)]);
            const { state: hostState } = await join(host, 'host-credential');
            const { state: guestState } = await join(guest, 'guest-credential');
            expect(hostState.selfId).toBe(hostState.leaderId);
            expect(guestState.selfId).not.toBe(hostState.selfId);
            expect(guestState.participants).toHaveLength(2);
            expect(new Set(guestState.participants.map(p => p.name)).size).toBe(2);
            const avatars = guestState.participants.map(p => p.emoji);
            expect(avatars.every(Boolean)).toBe(true);
            expect(new Set(avatars).size).toBe(2);
            expect(JSON.stringify(guestState)).not.toContain('credential');

            const closed = new Promise(resolve => guest.once('close', resolve));
            guest.close();
            await closed;

            const refreshed = new WebSocket(serverUrl);
            try {
                await connect(refreshed);
                const { state } = await join(refreshed, 'guest-credential');
                expect(state.selfId).toBe(guestState.selfId);
                expect(state.participants).toEqual(guestState.participants);
            } finally {
                refreshed.close();
            }
        } finally {
            host.close();
            guest.close();
        }
    });

    it('keeps Inclined ballots private and restricts reveal and reset to the facilitator', async () => {
        const host = new WebSocket(serverUrl);
        const guest = new WebSocket(serverUrl);
        const connect = (ws: WebSocket) => new Promise(resolve => ws.once('open', resolve));
        const receive = (ws: WebSocket) => new Promise<ServerMessage>(resolve => {
            ws.once('message', data => resolve(JSON.parse(data.toString())));
        });
        const send = (ws: WebSocket, message: object) => {
            const response = receive(ws);
            ws.send(JSON.stringify(message));
            return response;
        };
        const join = (ws: WebSocket, clientId: string) => send(ws, {
            type: 'JOIN_ROOM', roomId: 'inclined-ballots', estimationMode: 'INCLINED', clientId, isSpectator: false,
        });
        const reveal = { type: 'REQUEST_REVEAL', itemId: 'panel' };
        const reset = { type: 'REQUEST_NEXT_VOTE' };

        try {
            await Promise.all([connect(host), connect(guest)]);
            expect(await join(host, 'host')).toMatchObject({
                state: { participants: [{ isSpectator: true }] },
            });
            const hostRoster = receive(host);
            await join(guest, 'guest');
            await hostRoster;

            const reminder = { type: 'REQUEST_VOTE_REMINDER' };
            expect(await send(guest, reminder)).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });
            const guestReminder = receive(guest);
            expect(await send(host, reminder)).toEqual({
                type: 'VOTE_REMINDER', roomId: 'inclined-ballots', status: 'sent',
            });
            expect(await guestReminder).toEqual({
                type: 'VOTE_REMINDER', roomId: 'inclined-ballots', status: 'received',
            });
            host.send(JSON.stringify(reminder));

            const hostProgress = receive(host);
            expect(await send(guest, { type: 'SUBMIT_INCLINED_VOTE', choice: 'inclined' }))
                .toMatchObject({ state: { inclined: { voteCount: 1, ownVote: 'inclined' } } });
            const progress = await hostProgress as RoomSnapshotMessage;
            expect(progress.state.inclined).toEqual({ voteCount: 1 });
            expect(progress.state.currentEstimates).toBeUndefined();

            expect(await send(guest, reveal)).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });
            expect(await send(guest, { type: 'SUBMIT_INCLINED_VOTE', choice: 'notInclined' }))
                .toMatchObject({ state: { inclined: { voteCount: 1, ownVote: 'notInclined' } } });

            const guestResult = receive(guest);
            const result = await send(host, reveal) as RoomSnapshotMessage;
            expect(result.state.phase).toBe('REVEALED');
            expect(result.state.inclined).toEqual({ voteCount: 1, tally: { inclined: 0, notInclined: 1, unanimous: false } });
            expect(result.state.results).toBeUndefined();
            expect(await guestResult).toMatchObject({
                state: { inclined: { ownVote: 'notInclined', tally: { inclined: 0, notInclined: 1, unanimous: false } } },
            });

            guest.send(JSON.stringify({ type: 'SUBMIT_INCLINED_VOTE', choice: 'inclined' }));
            expect(await send(guest, reset)).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });

            const guestReset = receive(guest);
            expect(await send(host, reset)).toMatchObject({ state: { phase: 'VOTING', inclined: { voteCount: 0 } } });
            const nextRound = await guestReset as RoomSnapshotMessage;
            expect(nextRound.state.inclined).toEqual({ voteCount: 0 });

            const hostOptedIn = receive(guest);
            await send(host, { type: 'UPDATE_PARTICIPANT', isSpectator: false });
            await hostOptedIn;
            const hostVoted = receive(guest);
            await send(host, { type: 'SUBMIT_INCLINED_VOTE', choice: 'inclined' });
            await hostVoted;
            const hostOptedOut = receive(guest);
            expect(await send(host, { type: 'UPDATE_PARTICIPANT', isSpectator: true }))
                .toMatchObject({ state: { inclined: { voteCount: 0 } } });
            await hostOptedOut;
            const guestVoted = receive(host);
            await send(guest, { type: 'SUBMIT_INCLINED_VOTE', choice: 'inclined' });
            await guestVoted;

            expect(await send(host, reveal)).toMatchObject({
                state: { inclined: { tally: { inclined: 1, notInclined: 0, unanimous: true } } },
            });
        } finally {
            host.close();
            guest.close();
        }
    });

    it('resets room state on UPDATE_ROOM_SETTINGS', async () => {
        const ws = new WebSocket(serverUrl);
        await new Promise(resolve => ws.on('open', resolve));
        const uniqueRoom = `test-settings-${Date.now()}`;

        // 1. Join room
        ws.send(JSON.stringify({
            type: 'JOIN_ROOM',
            roomId: uniqueRoom,
            name: 'Leader',
            clientId: 'leader-123',
            isSpectator: false,
            estimationMode: 'PERT'
        }));

        // Wait for first snapshot
        await new Promise(resolve => ws.once('message', resolve));

        // 2. Submit estimate
        ws.send(JSON.stringify({
            type: 'SUBMIT_ESTIMATE',
            itemId: 'task-1',
            estimationMode: 'PERT',
            payload: { optimistic: 1, mostLikely: 2, pessimistic: 3 }
        }));

        // Wait for snapshot with vote
        const snapshotWithVote = await new Promise<RoomSnapshotMessage>(resolve => {
            ws.once('message', (data) => resolve(JSON.parse(data.toString())));
        });
        expect(snapshotWithVote.state.currentEstimates?.['leader-123']).toBeDefined();

        // 3. Update settings
        ws.send(JSON.stringify({
            type: 'UPDATE_ROOM_SETTINGS',
            availableEstimates: [1, 2, 3],
            estimationMode: 'POKER'
        }));

        // Wait for final snapshot with cleared state
        const finalSnapshot = await new Promise<RoomSnapshotMessage>(resolve => {
            ws.once('message', (data) => resolve(JSON.parse(data.toString())));
        });

        expect(finalSnapshot.state.phase).toBe('VOTING');
        expect(finalSnapshot.state.currentEstimates).toBeUndefined();
        expect(finalSnapshot.state.results).toBeUndefined();

        ws.close();
    });

    it('updates participant details on UPDATE_PARTICIPANT', async () => {
        const ws = new WebSocket(serverUrl);
        await new Promise(resolve => ws.on('open', resolve));
        const uniqueRoom = `test-participant-${Date.now()}`;

        // 1. Join room
        ws.send(JSON.stringify({
            type: 'JOIN_ROOM',
            roomId: uniqueRoom,
            name: 'OldName',
            emoji: '🐹',
            clientId: 'user-123',
            isSpectator: false,
            estimationMode: 'PERT'
        }));

        // Wait for first snapshot
        let snapshot = await new Promise<RoomSnapshotMessage>(resolve => {
            ws.once('message', (data) => resolve(JSON.parse(data.toString())));
        });
        
        let me = snapshot.state.participants.find(p => p.id === 'user-123');
        expect(me?.name).toBe('OldName');
        expect(me?.emoji).toBe('🐹');
        expect(me?.isSpectator).toBe(false);

        // 2. Update participant
        ws.send(JSON.stringify({
            type: 'UPDATE_PARTICIPANT',
            name: 'NewName',
            emoji: '😎',
            isSpectator: true
        }));

        // Wait for updated snapshot
        snapshot = await new Promise<RoomSnapshotMessage>(resolve => {
            ws.once('message', (data) => resolve(JSON.parse(data.toString())));
        });

        me = snapshot.state.participants.find(p => p.id === 'user-123');
        expect(me?.name).toBe('NewName');
        expect(me?.emoji).toBe('😎');
        expect(me?.isSpectator).toBe(true);
        
        ws.close();
    });
});

