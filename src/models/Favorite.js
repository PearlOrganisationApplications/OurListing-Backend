import mongoose from 'mongoose';

const favoriteSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    guestId: { type: String, default: null, trim: true },
    property: { type: mongoose.Schema.Types.ObjectId, ref: 'Property', required: true },
  },
  { timestamps: true }
);

// Ensure one favorite per user/property or guest/property pair
favoriteSchema.index(
  { user: 1, property: 1 },
  { unique: true, partialFilterExpression: { user: { $type: 'objectId' } } }
);
favoriteSchema.index(
  { guestId: 1, property: 1 },
  { unique: true, partialFilterExpression: { guestId: { $type: 'string' } } }
);

const Favorite = mongoose.model('Favorite', favoriteSchema);

export default Favorite;

