import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import User from '../models/User.js';

export const generateAccessToken = (userId) => {
  return jwt.sign({ id: userId }, process.env.ACCESS_TOKEN_SECRET, {
    expiresIn: '15m',
  });
}

export const generateRefreshToken = (userId) => {
  return jwt.sign({ id: userId, jti: crypto.randomBytes(16).toString('hex') }, process.env.REFRESH_TOKEN_SECRET, {
    expiresIn: '7d',
  });
}

