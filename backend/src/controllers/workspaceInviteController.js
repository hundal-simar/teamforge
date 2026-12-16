import crypto from 'crypto';
import { z } from 'zod';
import Workspace from '../models/Workspace.js';
import User from '../models/User.js';
import { sendInviteEmail } from '../utils/mailer.js';
import { logActivity } from '../services/activityLogger.js';
import { emailQueue } from '../queues/emailQueue.js';


const INVITE_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// POST /api/workspaces/:id/invite
export const inviteTeammate = async (req, res) => {
  try {
    const { id } = req.params;
    const { email, role = 'member' } = req.body;

    if (!email) return res.status(400).json({ message: 'Email is required' });
    if (typeof email !== 'string' || !z.string().email().safeParse(email).success) {
      return res.status(400).json({ message: 'Invalid email address' });
    }
    if (!['admin', 'member'].includes(role)) {
      return res.status(400).json({ message: 'Invalid role' });
    }

    const workspace = await Workspace.findById(id);
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    const requester = workspace.members.find(
      (m) => m.user.toString() === req.user._id.toString()
    );
    const isOwner = workspace.owner.toString() === req.user._id.toString();
    if (!isOwner && !(requester && requester.role === 'admin')) {
      return res.status(403).json({ message: 'Not authorized to invite' });
    }

    // Prevent duplicate active invite for same email
    workspace.inviteTokens = workspace.inviteTokens.filter(
      (t) => !(t.email === email && t.expiresAt > new Date())
    );

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + INVITE_EXPIRY_MS);

    // role now stored on the token itself
    workspace.inviteTokens.push({ email, token, role, expiresAt });
    await workspace.save();

    const inviteLink = `${process.env.CLIENT_URL}/join/${token}`;

    const queueWithTimeout = async (job, timeoutMs = 3000) => {
      let timeout;
      try {
        return await Promise.race([
          job,
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Queue timeout')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    };

  try {
  await queueWithTimeout(
    emailQueue.add('invite', { toEmail: email, workspaceName: workspace.name, inviteLink })
  );
  } catch (err) {
  console.error('Failed to queue invite email (continuing anyway):', err.message);
  }


    await logActivity({
    entityType: 'Workspace',
    entityId: workspace._id,
    action: 'invite_sent',
    userId: req.user._id,
    metadata: { invitedEmail: email },
  });

    res.status(200).json({ message: 'Invite sent successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error sending invite' });
  }
};

// POST /api/workspaces/join/:token
export const acceptInvite = async (req, res) => {
    console.log("JOIN CONTROLLER HIT");
  try {
    const { token } = req.params;

    const workspace = await Workspace.findOne({ 'inviteTokens.token': token });
    if (!workspace) {
      return res.status(400).json({ message: 'Invalid or expired invite link' });
    }

    const inviteEntry = workspace.inviteTokens.find((t) => t.token === token);
    if (!inviteEntry || inviteEntry.expiresAt < new Date()) {
      return res.status(400).json({ message: 'Invite link has expired' });
    }

    const invitedUser = await User.findOne({ email: inviteEntry.email });
    if (!invitedUser) {
      return res.status(200).json({
        needsRegistration: true,
        email: inviteEntry.email,
        token,
      });
    }

    console.log("Invite entry:", inviteEntry);
    console.log("Invited user:", invitedUser);

    const alreadyMember = workspace.members.some(
      (m) => m.user.toString() === invitedUser._id.toString()
    );
    console.log("Already member:", alreadyMember);
    if (!alreadyMember) {
      // use the role stored on the invite token, not a hardcoded default
      console.log("PUSHING MEMBER");

      workspace.members.push({ user: invitedUser._id, role: inviteEntry.role });
      await logActivity({
      entityType: 'Workspace',
      entityId: workspace._id,
      action: 'member_joined',
      userId: invitedUser._id,
      metadata: { role: inviteEntry.role },
    });
    }
    console.log("Members after push:", workspace.members);

    workspace.inviteTokens = workspace.inviteTokens.filter((t) => t.token !== token);
    await workspace.save();

    console.log("WORKSPACE SAVED");
    const freshWorkspace = await Workspace.findById(workspace._id);

    console.log("Members after save:", freshWorkspace.members);

    res.status(200).json({
      message: 'Successfully joined workspace',
      workspaceId: workspace._id,
      workspaceSlug: workspace.slug,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error accepting invite' });
  }
};