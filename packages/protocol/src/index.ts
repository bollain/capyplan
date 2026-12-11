import { z } from 'zod';

// --- Enums & Types ---

export const EstimationMode = {
    PERT: 'PERT',
    POKER: 'POKER',
    INCLINED: 'INCLINED',
} as const;

export type EstimationMode = (typeof EstimationMode)[keyof typeof EstimationMode];

export const RoomPhase = {
    VOTING: 'VOTING',
    ESTIMATING: 'ESTIMATING',
    REVEALED: 'REVEALED',
} as const;

export type RoomPhase = (typeof RoomPhase)[keyof typeof RoomPhase];

export interface Participant {
    id: string;
    name: string;
    emoji?: string;
    connected?: boolean;
    isSpectator?: boolean;
}

const InclinedChoiceSchema = z.enum(['inclined', 'notInclined']);
export type InclinedChoice = z.infer<typeof InclinedChoiceSchema>;

const InclinedStateSchema = z.object({
    voteCount: z.number(),
    ownVote: InclinedChoiceSchema.optional(),
    tally: z.object({
        inclined: z.number(),
        notInclined: z.number(),
        unanimous: z.boolean().optional(),
    }).optional(),
});

export interface RoomState {
    roomId: string;
    roomName?: string;
    leaderId: string;
    selfId?: string;
    inclined?: z.infer<typeof InclinedStateSchema>;
    participants: Participant[];
    phase: RoomPhase;
    estimationMode: EstimationMode;
    currentEstimates?: Record<string, unknown>;
    results?: Record<string, unknown>;
    availableEstimates?: number[];
}

// --- Messages: Client -> Server ---

export const JoinRoomSchema = z.object({
    type: z.literal('JOIN_ROOM'),
    roomId: z.string(),
    roomName: z.string().optional(),
    name: z.string().optional(),
    emoji: z.string().optional(),
    clientId: z.string(),
    isSpectator: z.boolean(),
    estimationMode: z.nativeEnum(EstimationMode).optional(),
    deck: z.array(z.number()).optional(),
});

export const LeaveRoomSchema = z.object({
    type: z.literal('LEAVE_ROOM'),
});

// For PERT, we expect optimistic, mostLikely, pessimistic.
// Using a discriminated union or just an object for now, kept extensible.
export const SubmitEstimateSchema = z.object({
    type: z.literal('SUBMIT_ESTIMATE'),
    itemId: z.string(),
    estimationMode: z.nativeEnum(EstimationMode),
    payload: z.object({
        optimistic: z.number().optional(),
        mostLikely: z.number().optional(),
        pessimistic: z.number().optional(),
        // Allow other fields for future modes
    }).passthrough(),
});

export const RequestRevealSchema = z.object({
    type: z.literal('REQUEST_REVEAL'),
    itemId: z.string(),
});

export const RequestNextVoteSchema = z.object({
    type: z.literal('REQUEST_NEXT_VOTE'),
});

export const UpdateRoomSettingsSchema = z.object({
    type: z.literal('UPDATE_ROOM_SETTINGS'),
    availableEstimates: z.array(z.number()),
    estimationMode: z.nativeEnum(EstimationMode).optional(),
});

export const RetractVoteSchema = z.object({
    type: z.literal('RETRACT_VOTE'),
});

export const UpdateParticipantSchema = z.object({
    type: z.literal('UPDATE_PARTICIPANT'),
    name: z.string().optional(),
    emoji: z.string().optional(),
    isSpectator: z.boolean().optional(),
});

const SubmitInclinedVoteSchema = z.object({
    type: z.literal('SUBMIT_INCLINED_VOTE'),
    choice: InclinedChoiceSchema,
});

export const ClientMessageSchema = z.discriminatedUnion('type', [
    JoinRoomSchema,
    LeaveRoomSchema,
    SubmitEstimateSchema,
    SubmitInclinedVoteSchema,
    z.object({ type: z.literal('REQUEST_VOTE_REMINDER') }),
    RequestRevealSchema,
    RequestNextVoteSchema,
    UpdateRoomSettingsSchema,
    RetractVoteSchema,
    UpdateParticipantSchema,
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// --- Messages: Server -> Client ---

export const RoomSnapshotSchema = z.object({
    type: z.literal('ROOM_SNAPSHOT'),
    state: z.object({
        roomId: z.string(),
        roomName: z.string().optional(),
        leaderId: z.string(),
        selfId: z.string().optional(),
        inclined: InclinedStateSchema.optional(),
        participants: z.array(z.object({
            id: z.string(),
            name: z.string(),
            emoji: z.string().optional(),
            connected: z.boolean().optional(),
            isSpectator: z.boolean().optional()
        })),
        phase: z.nativeEnum(RoomPhase),
        estimationMode: z.nativeEnum(EstimationMode),
        availableEstimates: z.array(z.number()).optional(),
        currentEstimates: z.record(z.unknown()).optional(),
        results: z.record(z.unknown()).optional(),
    }),
});

export const ErrorMessageSchema = z.object({
    type: z.literal('ERROR'),
    code: z.string(),
    message: z.string(),
});

export const RoomEventSchema = z.object({
    type: z.literal('ROOM_EVENT'),
    event: z.literal('REVEALED'),
    payload: z.object({
        userName: z.string(),
    }),
});

export const ServerMessageSchema = z.discriminatedUnion('type', [
    RoomSnapshotSchema,
    ErrorMessageSchema,
    RoomEventSchema,
    z.object({
        type: z.literal('VOTE_REMINDER'),
        roomId: z.string(),
        status: z.enum(['received', 'sent']),
    }),
]);

export type ServerMessage = z.infer<typeof ServerMessageSchema>;
