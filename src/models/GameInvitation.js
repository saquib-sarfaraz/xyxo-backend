import mongoose from "mongoose";

const gameInvitationSchema = new mongoose.Schema(
  {
    invitationId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    matchType: {
      type: String,
      enum: ["private", "ranked", "casual"],
      default: "private"
    },
    roomCode: {
      type: String,
      default: ""
    },
    status: {
      type: String,
      enum: ["pending", "accepted", "declined", "expired", "cancelled"],
      default: "pending",
      index: true
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true
    }
  },
  { timestamps: true, versionKey: false }
);

gameInvitationSchema.index({ recipient: 1, status: 1, expiresAt: 1 });
gameInvitationSchema.index({ sender: 1, recipient: 1, status: 1 });

export default mongoose.model("GameInvitation", gameInvitationSchema);
