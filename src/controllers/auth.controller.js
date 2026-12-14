import userModel from "../models/user_model.js"
import jwt from "jsonwebtoken"
import dotenv from "dotenv"
import {testemail} from "../services/email.service.js"
import bcrypt from "bcryptjs"
import tokenBlacklistModel from "../models/blacklist.model.js"
import cookieParser from "cookie-parser"
import { getRedisClient, hashToken, isRedisReady } from "../config/redis.js"

dotenv.config()


// user register controller and 
// api=POST /API/AUTH/REGITER

export const userRegisterController= async (req,res)=>{
    try {
        const {email,password,name,systemUser}=req.body

        const isExists= await userModel.findOne({
            email:email
        })

        if(isExists){
            return res.status(422).json({
                message:"user already exist",
                status:false
            })
        }
        const isBank = name.toLowerCase() === "bank" || email.toLowerCase() === "bank@harshbank.com";
        const user=await userModel.create({
            email,password,name,
            systemUser: isBank
        })
        //model will give every user a unique id that is user._id that u are sendin in payload of cookie
        const token = jwt.sign(
            { userId: user._id },
            process.env.JWT_SECRET,
            { expiresIn: "3d" }
        );
        //now we have to set this token in cokkie

        res.cookie("token",token)


        res.status(201).json({
            user:{
                _id:user._id,
                email:user.email,
                name:user.name,
                systemUser: user.systemUser
            },token
        })
        await testemail(user.email,user.name)
    } catch (error) {
        return res.status(400).json({
            message: error.message,
            status: false
        });
    }
}

//now logicn controllers
export const  userLoginController= async (req,res)=>{
    try {
        const {email,password}=req.body

        const user= await userModel.findOne({email}).select("+password +systemUser")

        if(!user){
            return res.status(401).json({
                message:"email or password is invalid",
                status:false
            })
        }

        const valid_password= await user.comparePassword(password)

        if(!valid_password){
            return res.status(401).json({
                message:"email or password is invalid",
                status:false
            })
        }
        const token = jwt.sign(
            { userId: user._id },
            process.env.JWT_SECRET,
            { expiresIn: "3d" }
        );
        //now we have to set this token in cokkie

        res.cookie("token",token)



        res.status(200).json({
            user:{
                _id:user._id,
                email:user.email,
                name:user.name,
                systemUser: user.systemUser
            },
            token
        })
    } catch (error) {
        return res.status(500).json({
            message: error.message,
            status: false
        });
    }
}

export const userLogoutcontroller = async (req,res)=>{

    const token =req.cookies?.token || req.headers.authorization?.split(" ")[1]
    if(!token){
        return res.status(200).json({
            message:"you are already logout"
        })
    }

    res.clearCookie("token");

    let storedInRedis = false;
    if (isRedisReady()) {
        try {
            const decoded = jwt.decode(token);
            const nowSec = Math.floor(Date.now() / 1000);
            const ttlSec = decoded?.exp ? Math.max(decoded.exp - nowSec, 1) : 60 * 60 * 24 * 3;
            const client = getRedisClient();
            await client.set(`bl:${hashToken(token)}`, "1", "EX", ttlSec);
            storedInRedis = true;
        } catch {
            storedInRedis = false;
        }
    }

    if (!storedInRedis || process.env.NODE_ENV === "test") {
        await tokenBlacklistModel.updateOne(
            { token },
            { $setOnInsert: { token } },
            { upsert: true }
        );
    }

    return res.status(200).json({
        message:"User logged out successfully"
    })
}

