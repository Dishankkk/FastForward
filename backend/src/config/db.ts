import dns from 'dns';

// Force Node.js to use Google DNS and IPv4 to bypass mobile hotspot restrictions
dns.setServers(['8.8.8.8', '8.8.4.4']);
dns.setDefaultResultOrder('ipv4first');

import mongoose from 'mongoose';

export async function connectToDatabase(): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI is not set in the environment');
  }
  // Force IPv4 and disable Happy Eyeballs to avoid TLS ECONNRESET on mobile hotspots
  await mongoose.connect(uri, {
    family: 4,
    autoSelectFamily: false,
  });
  console.log('[db] connected to MongoDB');
}