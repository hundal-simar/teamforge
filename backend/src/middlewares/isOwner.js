import Workspace from '../models/Workspace.js';
import User from '../models/User.js';
import mongoose from 'mongoose';


const isOwner = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid workspace id' });
    }

    const workspace = await Workspace.findById(req.params.id);
    if (!workspace) {
      return res.status(404).json({ message: 'Workspace not found' });
    }
    if (workspace.owner.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'You are not the owner of this workspace' });
    }
    next();
  } catch (error) {
    res.status(500).json({ message: 'Error checking ownership', error });
  }
};

export default isOwner;