"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Image from "next/image";
import {
  Globe,
  Users,
  UserCircle,
  TrendingUp,
  BookOpen,
  FileText,
  MonitorPlay,
  ScrollText,
  Sparkles,
  MapPin,
  BarChart2,
} from "lucide-react";
import DarkModeToggle from "./DarkModeToggle";

const navItems = [
  { label: "Ecosystem Insights", icon: Globe, href: "/" },
  { label: "Engaged Users\nby District", icon: Users, href: "/engaged-users" },
  { label: "Account Intelligence", icon: Sparkles, href: "/ai-opportunity-feed" },
  { label: "Persona Insights", icon: UserCircle, href: "/persona-insights" },
  { label: "Geo Insights", icon: MapPin, href: "/geo-insights" },
  { label: "Leads Insights", icon: TrendingUp, href: "/leads-insights" },
  { label: "Topic Insights", icon: BookOpen, href: "/topic-insights" },
  { label: "Content Insights", icon: FileText, href: "/content-insights" },
  { label: "Campaign Creative", icon: MonitorPlay, href: "/ad-samples" },
  { label: "Intent Report", icon: BarChart2, href: "/intent-report" },
  // { label: "School Board Minutes", icon: ScrollText, href: "/school-board-minutes" }, // hidden — re-enable when ready
];

export default function Sidebar() {
  const pathname = usePathname();
  const [lastUpdated, setLastUpdated] = useState("");

  useEffect(() => {
    const now = new Date();
    setLastUpdated(now.toLocaleString("en-US", {
      weekday: "short", month: "short", day: "numeric",
      year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
    }));
  }, []);

  return (
    <aside className="fixed left-0 top-0 h-screen w-48 bg-white border-r border-gray-100 flex flex-col z-10">
      {/* Branding */}
      <div className="px-4 py-4 border-b border-gray-100">
        {lastUpdated && (
          <p className="text-[12px] text-blue-500 font-medium mb-3">
            Last Updated: {lastUpdated}
          </p>
        )}
        <Image
          src="/datia-k12-logo.png"
          alt="DATIA K12"
          width={140}
          height={40}
          priority
        />
        <p className="text-[10px] font-semibold tracking-wide text-gray-400 uppercase mt-2 whitespace-nowrap">
          Intelligence Dashboard
        </p>
      </div>

      {/* Nav */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-0.5">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = pathname === item.href;
          return (
            <Link
              key={item.label}
              href={item.href}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-[0.84rem] font-medium transition-colors text-left ${
                isActive
                  ? "bg-indigo-50 text-indigo-700"
                  : "text-gray-600 hover:bg-gray-50 hover:text-gray-900"
              }`}
            >
              <Icon
                size={16}
                className={isActive ? "text-indigo-600" : "text-gray-400"}
              />
              <span style={{ whiteSpace: "pre-line" }}>{item.label}</span>
            </Link>
          );
        })}
      </nav>

      {/* Dark mode toggle — below the nav */}
      <div className="px-3 py-3 border-t border-gray-100">
        <DarkModeToggle />
      </div>

    </aside>
  );
}
