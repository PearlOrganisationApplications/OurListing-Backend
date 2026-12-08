import Property from "../models/Property.js";
import User from "../models/User.js";
import fs from "fs";
import path from "path";
import { generateAuthToken } from "../utils/authSecurity.js";

export const register = async (req, res) => {
  const { name, email, password, number, address, role } = req.body;

  try {
    const userExists = await User.findOne({ email });

    if (userExists) {
      return res.status(400).json({ message: "User already exists" });
    }

    let profilePicUrl = "";

    if (req.file) {
      const BASE_URL =
        // process.env.BASE_URL || "https://propertyapp.ddns.net";
        process.env.BASE_URL || "http://localhost:5001";

      profilePicUrl = `${BASE_URL}/uploads/${req.file.filename}`;
    }

    const user = await User.create({
      name,
      email,
      password,
      number,
      address,
      role,
      profilePic: profilePicUrl

    });

    if (user) {
      res.status(201).json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        token: generateAuthToken(user),
        profilePic: user.profilePic,

      });
    } else {
      res.status(400).json({ message: "Invalid user data" });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

export const login = async (req, res) => {
  const { email, password } = req.body;

  if (typeof email !== "string" || typeof password !== "string") {
    return res.status(401).json({ message: "Invalid email or password" });
  }

  try {
    const user = await User.findOne({ email });

    if (user && (await user.matchPassword(password))) {
      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        token: generateAuthToken(user),
      });
    } else {
      res.status(401).json({ message: "Invalid email or password" });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

export const logout = async (req, res) => {
  res.status(200).json({ message: "Logged out successfully" });
};

export const getUserProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("-password");

    if (user) {
      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        number: user.number,
        address: user.address,
        profile: user.profilePic
      });
    } else {
      res.status(404).json({ message: "User not found" });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

export const deleteProfile = async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findByIdAndDelete(userId);

    if (!user) {
      res.status(400).json({
        success: false,
        message: "User not exist",
      });
    }

    return res.status(200).json({
      success: true,
      message: "delete succesfully",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};


export const updateUserProfile = async (req, res) => {
  try {
    const { name, email, number, address } = req.body;

    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Check email already exists
    if (email && email !== user.email) {
      const emailExists = await User.findOne({
        email,
        _id: { $ne: user._id },
      });

      if (emailExists) {
        return res.status(400).json({
          success: false,
          message: "Email already exists",
        });
      }
    }

    // Handle profile pic update
    if (req.file) {
      // Delete old profile picture from server if it exists
      if (user.profilePic) {
        try {
          const parts = user.profilePic.split('/uploads/');
          if (parts.length > 1) {
            const oldFilename = parts[1];
            const oldFilePath = path.join(process.cwd(), 'uploads', oldFilename);
            if (fs.existsSync(oldFilePath)) {
              fs.unlinkSync(oldFilePath);
            }
          }
        } catch (err) {
          console.error("Error deleting old profile pic:", err.message);
        }
      }

      // Save new profile picture URL
      const BASE_URL = process.env.BASE_URL || "https://propertyapp.ddns.net";
      user.profilePic = `${BASE_URL}/uploads/${req.file.filename}`;
    }

    user.name = name || user.name;
    user.email = email || user.email;
    user.number = number || user.number;
    user.address = address || user.address;

    const updatedUser = await user.save();

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: {
        _id: updatedUser._id,
        name: updatedUser.name,
        email: updatedUser.email,
        role: updatedUser.role,
        number: updatedUser.number,
        address: updatedUser.address,
        profilePic: updatedUser.profilePic,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};





export const searchProperties = async (req, res) => {
  try {
    const {
      keyword,
      listingType,
      propertyType,
      minPrice,
      maxPrice,
      location,
      bedroom,
      bathroom,
      page = 1,
      limit = 10,
    } = req.query;

    const filter = {
      status: "ACTIVE",
    };

    // Search by title, info, location
    if (keyword) {
      filter.$or = [
        { title: { $regex: keyword, $options: "i" } },
        { info: { $regex: keyword, $options: "i" } },
        { location: { $regex: keyword, $options: "i" } },
      ];
    }

    if (listingType) {
      filter.listingType = listingType;
    }

    if (propertyType) {
      filter.propertyType = propertyType;
    }

    if (location) {
      filter.location = {
        $regex: location,
        $options: "i",
      };
    }

    if (bedroom) {
      filter["features.bedroom"] = { $gte: Number(bedroom) };
    }

    if (bathroom) {
      filter["features.bathroom"] = { $gte: Number(bathroom) };
    }

    if (minPrice || maxPrice) {
      filter.price = {};

      if (minPrice) {
        filter.price.$gte = Number(minPrice);
      }

      if (maxPrice) {
        filter.price.$lte = Number(maxPrice);
      }
    }

    const properties = await Property.find(filter)
      .populate("ownerId", "name email")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    const total = await Property.countDocuments(filter);

    return res.status(200).json({
      success: true,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / limit),
      searchData: properties,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};