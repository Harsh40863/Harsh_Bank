import express from "express"
import {userRegisterController} from "../controllers/auth.controller.js"
import {userLoginController} from "../controllers/auth.controller.js"
import {userLogoutcontroller} from "../controllers/auth.controller.js"
import { authLimiter } from "../middleware/rateLimit.middleware.js"

export const authRouter=express.Router()
//small size express object toi. handle request comes to it diverted by app


 authRouter.post("/register",authLimiter,userRegisterController)
 authRouter.post("/login",authLimiter,userLoginController)
 authRouter.get("/logout",userLogoutcontroller)



