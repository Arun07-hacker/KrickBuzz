import mongoose from 'mongoose';

/**
 * Atomic single-document lock coordinating prediction submissions and the
 * first delivery of each over across multiple server instances without
 * requiring MongoDB multi-document transactions.
 *
 * State machine:
 * - 'open': accepts predictions (increments `inFlightPredictions` during insert).
 * - 'locked': first ball of the over is starting/recorded; rejects new predictions (409).
 * - 'completed': 6 legal balls completed; rejects new predictions (400).
 */
const overLockSchema = new mongoose.Schema(
  {
    matchId: { type: String, required: true },
    cycleId: { type: String, required: true },
    innings: { type: Number, enum: [1, 2], required: true },
    over: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['open', 'locked', 'completed'],
      default: 'open'
    },
    inFlightPredictions: {
      type: Number,
      default: 0,
      min: 0
    },
    activeTokens: {
      type: [String],
      default: []
    },
    lockedAt: {
      type: Date,
      default: null
    }
  },
  {
    collection: 'overLocks',
    timestamps: true,
    versionKey: false
  }
);

overLockSchema.index({ matchId: 1, cycleId: 1, innings: 1, over: 1 }, { unique: true });

export const OverLock = mongoose.models.OverLock || mongoose.model('OverLock', overLockSchema);
